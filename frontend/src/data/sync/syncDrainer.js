// Sync drainer — the FIFO drain loop, with a single-flight concurrent-
// drain guard.
//
// This file owns:
//   - the drain loop itself: claim -> execute -> classify -> act,
//     repeated until the queue is exhausted or a transient/auth failure
//     requires stopping
//   - recovery-once-per-actual-drain: recoverStaleProcessingEntries() is
//     called exactly once at the start of each NEW drain execution, not
//     once per drain() call -- a caller joining an in-flight drain does
//     not trigger a second recovery pass
//   - the single-flight concurrent-drain guard: multiple concurrent
//     drain() calls share exactly one actual drain execution and its
//     one resulting Promise, analogous to authManager.js's own
//     single-flight refresh guard but a distinct, processor-level
//     mechanism -- not a reuse of that one
//   - summarizing what happened as a DrainResult
//
// This file does NOT own:
//   - claiming/deleting/marking queue rows (syncQueueLifecycle.js)
//   - sending the HTTP request or classifying the raw error type
//     (syncEntryExecutor.js)
//   - deciding WHAT the classified outcome means as a policy
//     (syncFailureClassifier.js) -- this module only acts on the
//     decision it's handed
//   - retry/backoff timing, connectivity listeners, background sync, or
//     any UI concern -- explicitly out of scope for Phase 6C

import { SYNC_ACTION, classifySyncOutcome } from './syncFailureClassifier.js';
import { LOCK_STOP_REASON, runWithLock } from './drainLock.js';

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * @param {{
 *   syncQueueLifecycle: ReturnType<import('./syncQueueLifecycle.js').createSyncQueueLifecycle>,
 *   syncEntryExecutor: ReturnType<import('./syncEntryExecutor.js').createSyncEntryExecutor>,
 *   isSignedIn?: () => boolean,
 *   runExclusive?: (task: () => Promise<DrainResult>) => Promise<DrainResult>,
 *   allowUnlocked?: boolean,
 * }} deps
 *   isSignedIn: when supplied and it returns false, drain() does not touch the
 *   queue or the network (see drain()). Omitted means "always drain".
 *   runExclusive: every drain runs inside it, so drains in different tabs take
 *   turns (see drainLock.js). REQUIRED: a drain only ever runs once the lock is
 *   held. Without a runner, or when the runner reports no Web Locks or cannot take
 *   the lock, drain() resolves with `stopped: true` and reason 'lockUnavailable' /
 *   'lockFailed' having claimed, recovered and sent nothing. There is no
 *   same-tab-only fallback.
 *   allowUnlocked: tests only. States, at the construction site, that this drainer
 *   is deliberately not coordinated; production code never sets it.
 * @returns {{ drain: () => Promise<DrainResult> }}
 */
export function createSyncDrainer({ syncQueueLifecycle, syncEntryExecutor, isSignedIn, runExclusive, allowUnlocked = false }) {
  if (!syncQueueLifecycle || !syncEntryExecutor) {
    throw new TypeError('createSyncDrainer requires { syncQueueLifecycle, syncEntryExecutor }.');
  }
  if (runExclusive !== undefined && typeof runExclusive !== 'function') {
    throw new TypeError('createSyncDrainer runExclusive must be a function.');
  }
  // Said once per drainer: a browser without Web Locks stays that way, and this must not repeat on
  // every trigger. A failed lock request is said every time (it can differ, and it is rarer).
  let warnedUnavailable = false;

  // Single-flight guard: while a drain is actually running, every
  // concurrent drain() caller receives THIS SAME promise rather than
  // starting a second, independent drain execution.
  let inFlightDrain = null;

  /**
   * Run one actual drain execution: recovery once, then the strict
   * claim -> execute -> classify -> act loop until the queue is
   * exhausted or a transient/auth failure requires stopping.
   *
   * Deliberately NOT wrapped in a try/catch around the whole loop -- an
   * unexpected error from executeSyncEntry() (something outside the
   * four documented SYNC_OUTCOME kinds, per its own rethrow contract)
   * or from classifySyncOutcome() (an unrecognized outcome kind) must
   * propagate out of this function and reject the drain promise, not be
   * reinterpreted as a queue-policy outcome. The entry that was being
   * processed when this happens remains in Dexie as 'processing' --
   * left exactly as-is, not modified further -- and a later drain's own
   * recovery pass will return it to 'pending'.
   *
   * @returns {Promise<DrainResult>}
   */
  async function runDrain() {
    await syncQueueLifecycle.recoverStaleProcessingEntries();

    let processed = 0;
    let failed = 0;
    let stopped = false;
    let reason = null;

    for (;;) {
      // Re-checked before EVERY claim, not only when the drain starts: the session can change
      // while a drain runs (another tab signs in as a different account, or this one signs out),
      // and a queue must never be sent under a session it does not belong to.
      if (isSignedIn && !isSignedIn()) {
        stopped = true;
        reason = 'signedOut';
        break;
      }
      const entry = await syncQueueLifecycle.claimNextPending();
      if (!entry) {
        // Queue exhausted -- normal termination, not a stop condition.
        break;
      }

      const outcome = await syncEntryExecutor.executeSyncEntry(entry);
      const decision = classifySyncOutcome(outcome);

      if (decision.action === SYNC_ACTION.DELETE) {
        await syncQueueLifecycle.markSucceeded(entry.localId);
        processed += 1;
        continue;
      }

      if (decision.action === SYNC_ACTION.MARK_FAILED) {
        await syncQueueLifecycle.markFailed(entry.localId, decision.lastError);
        failed += 1;
        continue;
      }

      // SYNC_ACTION.STOP_DRAIN -- the entry stays exactly as claimed
      // ('processing' in Dexie); this drain execution stops here. A
      // later drain will reclaim it as 'pending' via its own recovery
      // pass, then retry it.
      stopped = true;
      reason = decision.reason;
      break;
    }

    return { processed, failed, stopped, reason };
  }

  /**
   * Drain the sync queue. If a drain is already in progress, returns
   * the SAME promise -- this call joins the existing execution rather
   * than starting a second one. The next call after the current drain
   * settles (successfully or by rejecting) starts a genuinely fresh
   * drain execution, including its own recovery pass.
   *
   * @returns {Promise<DrainResult>}
   */
  const signedOutResult = () => ({ processed: 0, failed: 0, stopped: true, reason: 'signedOut' });

  const lockStopResult = (reason) => ({ processed: 0, failed: 0, stopped: true, reason });

  /**
   * Run one drain turn only while the lock is held. If it cannot be held, nothing is touched: not
   * the queue, not the stale-entry recovery (which runs inside the turn), not the network.
   */
  async function runLocked(turn) {
    if (!runExclusive && allowUnlocked) return turn();
    const outcome = await runWithLock(runExclusive, turn);
    if (outcome.acquired) return outcome.result;
    if (outcome.reason === LOCK_STOP_REASON.UNAVAILABLE) {
      if (!warnedUnavailable) {
        warnedUnavailable = true;
        console.warn(
          'Sync is paused: this browser does not support Web Locks, which ShopStock needs to send changes safely. ' +
            'Your changes are saved on this device and will be sent once you open ShopStock in a browser that supports Web Locks ' +
            '(current Chrome, Edge, Firefox or Safari).'
        );
      }
    } else {
      console.warn(
        'Sync is paused: the sync lock could not be taken, so nothing was sent. Your changes are safe and it will try again at the next sync.',
        outcome.error
      );
    }
    return lockStopResult(outcome.reason);
  }

  function drain() {
    // Signed out: there is nothing a request could achieve, and sending one is
    // harmful. With no session apiClient's 401 recovery has no refresh token to
    // use, so the request is retried without credentials and the 401 that comes
    // back is classified as a permanent rejection of the ENTRY: every queued
    // entry would be marked 'failed', and failed entries are never retried.
    // Entries are left exactly as they are ('pending'), and the next drain that
    // runs while signed in (startup after a restored session, or the login
    // screen's drain) delivers them. A drain already in flight is joined as usual.
    if (!inFlightDrain && isSignedIn && !isSignedIn()) {
      return Promise.resolve(signedOutResult());
    }
    if (!inFlightDrain) {
      // With runExclusive this may wait for another tab's drain. Sign-in state can
      // change while waiting, so it is checked again once it is this drain's turn.
      const turn = async () => (isSignedIn && !isSignedIn() ? signedOutResult() : runDrain());
      inFlightDrain = runLocked(turn).finally(() => {
        inFlightDrain = null;
      });
    }
    return inFlightDrain;
  }

  return { drain };
}

/**
 * @typedef {{
 *   processed: number,
 *   failed: number,
 *   stopped: boolean,
 *   reason: string | null, // 'signedOut', 'lockUnavailable', 'lockFailed', or a classifier STOP reason
 * }} DrainResult
 */
