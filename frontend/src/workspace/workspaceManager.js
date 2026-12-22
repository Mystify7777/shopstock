// Decides which owner's workspace is open, and keeps exactly one open (#39 P2).
//
// The answer comes from the session, in this order:
//   - signed in:      the access token's owner;
//   - not signed in but a session is stored (offline start, or the session ended and can still be
//     retried): the owner stored beside that session's refresh token;
//   - no stored session: nobody, so no workspace.
// A stored session without an owner (written before owner ids were stored, or a token that carries
// none) cannot be mapped to a database. That is `ownerUnknown`: nothing is opened, and no other
// owner's data is ever used as a guess.
//
// Opening a workspace never makes the session look signed in: authManager owns that, and the
// workspace's own guards require it before anything is sent.
//
// Every change is applied one at a time, each re-reading the session as it is by then, so a
// burst of status changes ends on the right workspace. The session is also re-read AFTER a
// workspace has opened and before it is published: if the account moved on while it was opening
// (a slow open, or an open that failed), that workspace is closed without ever being reported
// ready or failed, and the loop starts again from the session as it now is.
//
// Teardown policy: a workspace that cannot be closed is KEPT (not forgotten) and reported as
// FAILED / closeFailed, and nothing else is opened. Trying again retries the close. At most one
// workspace is ever open, and the manager never claims an owner transition it did not finish.

export const WORKSPACE_PHASE = Object.freeze({
  IDLE: 'idle',
  OPENING: 'opening',
  CLOSING: 'closing',
  READY: 'ready',
  OWNER_UNKNOWN: 'ownerUnknown',
  FAILED: 'failed'
});

export const OWNER_UNKNOWN_REASON = Object.freeze({
  NOT_STORED_YET: 'notStoredYet',
  TOKEN_WITHOUT_OWNER: 'tokenWithoutOwner'
});

// Why a FAILED state is failed. CLOSE_FAILED matters most: the previous owner's database may
// still be open, so no other owner's workspace is opened until closing it has succeeded.
export const FAILURE_REASON = Object.freeze({
  OPEN_FAILED: 'openFailed',
  CLOSE_FAILED: 'closeFailed'
});

const AUTHENTICATED = 'authenticated'; // AUTH_STATUS.AUTHENTICATED; kept literal so this file imports no auth code

/**
 * @param {{
 *   authManager: { getStatus: Function, getOwnerId: Function, subscribe: Function },
 *   sessionStore: { getRefreshToken: Function, getOwnerId: Function },
 *   createWorkspace: (ownerId: string) => { ownerId: string, services: object, start: Function, close: Function },
 * }} deps
 */
export function createWorkspaceManager({ authManager, sessionStore, createWorkspace }) {
  let state = { phase: WORKSPACE_PHASE.IDLE, ownerId: null, workspace: null, reason: null, error: null };
  let current = null;
  const listeners = new Set();
  let queue = Promise.resolve();

  function setState(next) {
    state = { phase: WORKSPACE_PHASE.IDLE, ownerId: null, workspace: null, reason: null, error: null, ...next };
    for (const listener of [...listeners]) {
      try {
        listener(state);
      } catch (error) {
        console.error('workspaceManager listener threw:', error);
      }
    }
  }

  async function resolveTarget() {
    if (authManager.getStatus() === AUTHENTICATED) {
      const ownerId = authManager.getOwnerId();
      return ownerId
        ? { kind: 'owner', ownerId }
        : { kind: 'unknown', reason: OWNER_UNKNOWN_REASON.TOKEN_WITHOUT_OWNER };
    }
    if (!(await sessionStore.getRefreshToken())) return { kind: 'none' };
    const ownerId = await sessionStore.getOwnerId();
    return ownerId ? { kind: 'owner', ownerId } : { kind: 'unknown', reason: OWNER_UNKNOWN_REASON.NOT_STORED_YET };
  }

  /** @returns {Promise<boolean>} true if no workspace is open any more; false (and FAILED) if closing failed */
  async function closeCurrent() {
    if (!current) return true;
    const old = current;
    // Stop showing it right away: from here the screens are gone, while it finishes closing.
    setState({ phase: WORKSPACE_PHASE.CLOSING, ownerId: old.ownerId });
    try {
      await old.close();
      current = null;
      return true;
    } catch (error) {
      console.error('Closing the previous workspace failed.', error);
      // `current` stays set so the next sync() retries the close, and nothing new is opened meanwhile.
      setState({ phase: WORKSPACE_PHASE.FAILED, ownerId: old.ownerId, reason: FAILURE_REASON.CLOSE_FAILED, error });
      return false;
    }
  }

  async function reconcile() {
    for (;;) {
      const target = await resolveTarget();

      if (target.kind === 'owner' && current && current.ownerId === target.ownerId && state.phase === WORKSPACE_PHASE.READY) {
        return; // already the right one
      }

      if (!(await closeCurrent())) return;

      if (target.kind === 'none') return setState({ phase: WORKSPACE_PHASE.IDLE });
      if (target.kind === 'unknown') return setState({ phase: WORKSPACE_PHASE.OWNER_UNKNOWN, reason: target.reason });

      setState({ phase: WORKSPACE_PHASE.OPENING, ownerId: target.ownerId });
      let workspace = null;
      let failure = null;
      try {
        workspace = createWorkspace(target.ownerId);
        current = workspace;
        await workspace.start();
      } catch (error) {
        failure = error;
      }

      // Opening takes time, and the account can change meanwhile. Publish nothing for an owner who is
      // no longer the target: close what was opened and start over from the session as it is now.
      const latest = await resolveTarget();
      if (!(latest.kind === 'owner' && latest.ownerId === target.ownerId)) {
        if (!(await closeCurrent())) return;
        continue;
      }

      if (failure) {
        console.error('Could not open the shop data.', failure);
        if (!(await closeCurrent())) return;
        return setState({ phase: WORKSPACE_PHASE.FAILED, ownerId: target.ownerId, reason: FAILURE_REASON.OPEN_FAILED, error: failure });
      }
      return setState({ phase: WORKSPACE_PHASE.READY, ownerId: target.ownerId, workspace });
    }
  }

  /** Re-read the session and open, swap or close the workspace to match. Never rejects. */
  function sync() {
    queue = queue.then(reconcile).catch((error) => console.error('workspaceManager.sync failed unexpectedly.', error));
    return queue;
  }

  /** Follow the session from now on. @returns {() => void} stop following */
  function watch() {
    return authManager.subscribe(() => {
      void sync();
    });
  }

  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  return { getState: () => state, subscribe, sync, watch };
}
