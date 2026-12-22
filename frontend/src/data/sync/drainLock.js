// One drain at a time ACROSS TABS (and installed-app windows).
//
// syncDrainer's single-flight guard is a variable inside one tab, so two tabs open
// on the same IndexedDB can drain the same queue at once. Each claim is atomic, so
// no entry is claimed twice, but the ORDER is not: while tab A is still sending a
// product's create, tab B can claim and send that product's stock event, which the
// server rejects as "not found", and a permanent rejection is never retried. Stock
// events are order-sensitive in general (a reversal before the event it reverses
// fails the same way). A drain's start-up also resets every 'processing' entry to
// 'pending', including one another tab is sending right now.
//
// The Web Locks API gives the missing guarantee: a named lock granted to one holder
// at a time, queued FIFO, and released automatically when the holder's page closes
// or crashes. So a second drain WAITS for the first, then finds whatever is left
// (usually nothing), and an entry abandoned by a closed tab is recovered by the next
// holder, with no one else sending in the meantime.
//
// SYNC FAILS CLOSED WITHOUT IT (#39, contract section G, as decided for PR #72). Where the API is
// missing, or a lock cannot be taken, NOTHING is drained and NOTHING is pulled: no entry is
// claimed, recovered or sent, and the result says why. There is no same-tab-only fallback. A
// per-tab guard (syncDrainer's single-flight) only stops one tab from draining twice; it cannot
// stop two tabs, so it is not a substitute for this lock, and sync is not allowed to look like it
// is serialised when it is not. The user-visible consequence: in a browser without Web Locks,
// changes are saved on the device and wait; they are not sent until a supported browser is used.
//
// Three outcomes are kept distinct, here and nowhere else, so outbound and inbound sync report
// them identically:
//   - no Web Locks            -> LOCK_STOP_REASON.UNAVAILABLE  (a property of the browser)
//   - the lock was not taken  -> LOCK_STOP_REASON.FAILED      (the request was rejected)
//   - the work itself threw   -> the error propagates; it is NOT a lock problem. The lock is
//     released when the work settles, whichever way it settles.

export const DRAIN_LOCK_NAME = 'shopstock-sync-drain';

/** Why a drain or a pull did nothing because of the lock. Shared by outbound and inbound sync. */
export const LOCK_STOP_REASON = Object.freeze({
  UNAVAILABLE: 'lockUnavailable',
  FAILED: 'lockFailed'
});

/** Thrown by the required runner, before any work starts, when the browser has no Web Locks. */
export class WebLocksUnavailableError extends Error {
  constructor() {
    super('The Web Locks API is not available in this browser.');
    this.name = 'WebLocksUnavailableError';
  }
}

// Each owner has its own queue in its own database (#39 P2), so each owner has its own lock: two
// accounts' drains never wait for each other, and one account's drain is still serialised across
// tabs. Slice 4's pull takes this same lock.
/** @param {string} [ownerId] @returns {string} */
export function drainLockName(ownerId) {
  return ownerId ? `${DRAIN_LOCK_NAME}:${ownerId}` : DRAIN_LOCK_NAME;
}

/**
 * @param {{ request: Function } | undefined} [locks] A LockManager; defaults to navigator.locks.
 * @param {string} [ownerId] the owner whose queue this lock guards
 * @returns {((task: () => Promise<any>) => Promise<any>) | undefined}
 */
export function createWebLocksRunExclusive(locks = globalThis.navigator?.locks, ownerId) {
  if (!locks || typeof locks.request !== 'function') return undefined;
  const name = drainLockName(ownerId);
  return (task) => locks.request(name, () => task());
}

/**
 * Like createWebLocksRunExclusive, but it ALWAYS returns a runner, and the browser is asked each
 * time it runs, not once at start-up. With no Web Locks the runner rejects with
 * WebLocksUnavailableError without running the task, so "unavailable" is a result of the call
 * (and clears the moment locks become available) rather than a missing function that a caller
 * might treat as "no coordination needed".
 *
 * @param {() => ({ request: Function } | null | undefined)} [getLocks] default: navigator.locks
 * @param {string} [ownerId]
 * @returns {(task: () => Promise<any>) => Promise<any>}
 */
export function createRequiredWebLocksRunExclusive(getLocks = () => globalThis.navigator?.locks, ownerId) {
  return (task) => {
    // `?? null`: an `undefined` here would trigger createWebLocksRunExclusive's default and silently
    // substitute navigator.locks for a getter that said "none".
    const run = createWebLocksRunExclusive(getLocks() ?? null, ownerId);
    return run ? run(task) : Promise.reject(new WebLocksUnavailableError());
  };
}

/**
 * Run `task` under the lock and say what happened, telling the three outcomes apart. The task is
 * NEVER started unless the lock was granted. Used by the outbound drainer and by slice 4's pull.
 *
 * @param {((task: () => Promise<any>) => Promise<any>) | undefined} runExclusive undefined counts as unavailable
 * @param {() => Promise<any>} task
 * @returns {Promise<{ acquired: true, result: any } | { acquired: false, reason: string, error?: unknown }>}
 * @throws whatever `task` throws (after the lock has been released)
 */
export async function runWithLock(runExclusive, task) {
  if (typeof runExclusive !== 'function') return { acquired: false, reason: LOCK_STOP_REASON.UNAVAILABLE };
  let started = false;
  try {
    const result = await runExclusive(() => {
      started = true;
      return task();
    });
    return { acquired: true, result };
  } catch (error) {
    if (started) throw error; // the work threw: not a lock problem, and the lock is already released
    if (error instanceof WebLocksUnavailableError) return { acquired: false, reason: LOCK_STOP_REASON.UNAVAILABLE };
    return { acquired: false, reason: LOCK_STOP_REASON.FAILED, error };
  }
}
