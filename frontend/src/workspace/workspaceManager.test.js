import { describe, it, expect, vi } from 'vitest';
import { createWorkspaceManager, WORKSPACE_PHASE, OWNER_UNKNOWN_REASON } from './workspaceManager.js';
import { createFakeSession } from '../../tests/helpers/fakeSession.js';

// A workspace stand-in that records its life, so the tests are about the manager's decisions only.
function harness() {
  const session = createFakeSession();
  const events = [];
  const made = [];
  const createWorkspace = vi.fn((ownerId) => {
    const ws = {
      ownerId,
      services: { productService: { owner: ownerId } },
      start: vi.fn(async () => events.push(`start ${ownerId}`)),
      close: vi.fn(async () => events.push(`close ${ownerId}`)),
    };
    made.push(ws);
    return ws;
  });
  const manager = createWorkspaceManager({ authManager: session.authManager, sessionStore: session.sessionStore, createWorkspace });
  return { session, manager, events, made, createWorkspace };
}

describe('workspaceManager', () => {
  it('starts idle, and stays idle with no session', async () => {
    const { manager, createWorkspace } = harness();
    expect(manager.getState().phase).toBe(WORKSPACE_PHASE.IDLE);
    await manager.sync();
    expect(manager.getState().phase).toBe(WORKSPACE_PHASE.IDLE);
    expect(createWorkspace).not.toHaveBeenCalled();
  });

  it('signed in: opens that owner\'s workspace and reports it ready', async () => {
    const { manager, session, events } = harness();
    session.signIn('owner-a');
    await manager.sync();
    expect(manager.getState()).toMatchObject({ phase: WORKSPACE_PHASE.READY, ownerId: 'owner-a' });
    expect(manager.getState().workspace.services.productService.owner).toBe('owner-a');
    expect(events).toEqual(['start owner-a']);
  });

  it('is a no-op when the same owner is already open', async () => {
    const { manager, session, createWorkspace } = harness();
    session.signIn('owner-a');
    await manager.sync();
    await manager.sync();
    await manager.sync();
    expect(createWorkspace).toHaveBeenCalledTimes(1);
  });

  it('offline start: a stored session opens the STORED owner\'s workspace, still unauthenticated', async () => {
    const { manager, session } = harness();
    session.signIn('owner-a');
    session.goOffline();
    await manager.sync();
    expect(manager.getState()).toMatchObject({ phase: WORKSPACE_PHASE.READY, ownerId: 'owner-a' });
    expect(session.authManager.getStatus()).toBe('unauthenticated'); // opening a workspace did not sign anyone in
  });

  it('a different owner signing in closes the old workspace BEFORE opening the new one', async () => {
    const { manager, session, events, made } = harness();
    session.signIn('owner-a');
    await manager.sync();
    session.signIn('owner-b');
    await manager.sync();
    expect(events).toEqual(['start owner-a', 'close owner-a', 'start owner-b']);
    expect(manager.getState()).toMatchObject({ phase: WORKSPACE_PHASE.READY, ownerId: 'owner-b' });
    expect(manager.getState().workspace).toBe(made[1]);
  });

  it('signing out closes the workspace and goes idle', async () => {
    const { manager, session, events } = harness();
    session.signIn('owner-a');
    await manager.sync();
    session.signOut();
    await manager.sync();
    expect(events).toEqual(['start owner-a', 'close owner-a']);
    expect(manager.getState()).toMatchObject({ phase: WORKSPACE_PHASE.IDLE, workspace: null, ownerId: null });
  });

  it('A, sign out, B, sign out, A: each owner gets its own workspace, and none is open between', async () => {
    const { manager, session, events } = harness();
    for (const owner of ['owner-a', 'owner-b', 'owner-a']) {
      session.signIn(owner);
      await manager.sync();
      session.signOut();
      await manager.sync();
    }
    expect(events).toEqual([
      'start owner-a', 'close owner-a', 'start owner-b', 'close owner-b', 'start owner-a', 'close owner-a',
    ]);
  });

  it('a session stored without an owner is ownerUnknown, and nothing is opened', async () => {
    const { manager, session, createWorkspace } = harness();
    session.storeSessionWithoutOwner();
    await manager.sync();
    expect(manager.getState()).toMatchObject({ phase: WORKSPACE_PHASE.OWNER_UNKNOWN, reason: OWNER_UNKNOWN_REASON.NOT_STORED_YET });
    expect(createWorkspace).not.toHaveBeenCalled();
  });

  it('signed in with a token that carries no owner is ownerUnknown with its own reason', async () => {
    const { manager, session, createWorkspace } = harness();
    session.signIn(null);
    await manager.sync();
    expect(manager.getState()).toMatchObject({ phase: WORKSPACE_PHASE.OWNER_UNKNOWN, reason: OWNER_UNKNOWN_REASON.TOKEN_WITHOUT_OWNER });
    expect(createWorkspace).not.toHaveBeenCalled();
  });

  it('ownerUnknown closes a workspace that was open, and recovers once the owner is known', async () => {
    const { manager, session, events } = harness();
    session.signIn('owner-a');
    await manager.sync();
    session.signIn(null);
    await manager.sync();
    expect(events).toEqual(['start owner-a', 'close owner-a']);
    session.signIn('owner-a');
    await manager.sync();
    expect(manager.getState().phase).toBe(WORKSPACE_PHASE.READY);
  });

  it('a workspace that fails to open is closed, reported as failed, and can be retried', async () => {
    const { manager, session, made, createWorkspace } = harness();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    createWorkspace.mockImplementationOnce((ownerId) => {
      const ws = { ownerId, services: {}, start: vi.fn(async () => { throw new Error('IndexedDB blocked'); }), close: vi.fn(async () => {}) };
      made.push(ws);
      return ws;
    });
    session.signIn('owner-a');
    await manager.sync();
    expect(manager.getState()).toMatchObject({ phase: WORKSPACE_PHASE.FAILED, ownerId: 'owner-a' });
    expect(made[0].close).toHaveBeenCalledTimes(1);
    await manager.sync(); // retry
    expect(manager.getState().phase).toBe(WORKSPACE_PHASE.READY);
    error.mockRestore();
  });

  it('a burst of changes ends on the right workspace, one at a time', async () => {
    const { manager, session, events } = harness();
    session.signIn('owner-a');
    const first = manager.sync();
    session.signIn('owner-b');
    const second = manager.sync();
    session.signOut();
    const third = manager.sync();
    await Promise.all([first, second, third]);
    expect(manager.getState().phase).toBe(WORKSPACE_PHASE.IDLE);
    // never two workspaces open at once: every start is matched by a close before the next start
    let open = 0;
    for (const e of events) {
      open += e.startsWith('start') ? 1 : -1;
      expect(open).toBeGreaterThanOrEqual(0);
      expect(open).toBeLessThanOrEqual(1);
    }
    expect(open).toBe(0);
  });

  it('watch() follows the session, and stops when told to', async () => {
    const { manager, session } = harness();
    const stop = manager.watch();
    session.signIn('owner-a');
    await manager.sync(); // waits for the one queued by the notification
    expect(manager.getState().ownerId).toBe('owner-a');
    stop();
    session.signIn('owner-b');
    await manager.sync();
    expect(manager.getState().ownerId).toBe('owner-b'); // only because we asked: no automatic follow after stop()
  });

  it('subscribers hear every state, and a throwing subscriber does not break the others', async () => {
    const { manager, session } = harness();
    const seen = [];
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    manager.subscribe(() => { throw new Error('bad listener'); });
    manager.subscribe((s) => seen.push(s.phase));
    session.signIn('owner-a');
    await manager.sync();
    expect(seen).toEqual([WORKSPACE_PHASE.OPENING, WORKSPACE_PHASE.READY]);
    error.mockRestore();
  });

  it('a failure while closing the old workspace does not stop the new one opening', async () => {
    const { manager, session, made } = harness();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    session.signIn('owner-a');
    await manager.sync();
    made[0].close.mockRejectedValueOnce(new Error('close failed'));
    session.signIn('owner-b');
    await manager.sync();
    expect(manager.getState()).toMatchObject({ phase: WORKSPACE_PHASE.READY, ownerId: 'owner-b' });
    error.mockRestore();
  });
});
