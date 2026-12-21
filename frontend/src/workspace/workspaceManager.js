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
// burst of status changes ends on the right workspace.

export const WORKSPACE_PHASE = Object.freeze({
  IDLE: 'idle',
  OPENING: 'opening',
  READY: 'ready',
  OWNER_UNKNOWN: 'ownerUnknown',
  FAILED: 'failed'
});

export const OWNER_UNKNOWN_REASON = Object.freeze({
  NOT_STORED_YET: 'notStoredYet',
  TOKEN_WITHOUT_OWNER: 'tokenWithoutOwner'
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

  async function closeCurrent() {
    if (!current) return;
    const old = current;
    current = null;
    try {
      await old.close();
    } catch (error) {
      console.error('Closing the previous workspace failed.', error);
    }
  }

  async function reconcile() {
    const target = await resolveTarget();

    if (target.kind === 'owner' && current && current.ownerId === target.ownerId && state.phase === WORKSPACE_PHASE.READY) {
      return; // already the right one
    }

    await closeCurrent();

    if (target.kind === 'none') return setState({ phase: WORKSPACE_PHASE.IDLE });
    if (target.kind === 'unknown') return setState({ phase: WORKSPACE_PHASE.OWNER_UNKNOWN, reason: target.reason });

    setState({ phase: WORKSPACE_PHASE.OPENING, ownerId: target.ownerId });
    let workspace;
    try {
      workspace = createWorkspace(target.ownerId);
      current = workspace;
      await workspace.start();
      setState({ phase: WORKSPACE_PHASE.READY, ownerId: target.ownerId, workspace });
    } catch (error) {
      console.error('Could not open the shop data.', error);
      if (current === workspace) current = null;
      try {
        await workspace?.close();
      } catch {
        // already failing; nothing more to do
      }
      setState({ phase: WORKSPACE_PHASE.FAILED, ownerId: target.ownerId, error });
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
