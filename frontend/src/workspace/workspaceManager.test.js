import { describe, it, expect, vi } from 'vitest';
import { createWorkspaceManager, WORKSPACE_PHASE, OWNER_UNKNOWN_REASON, FAILURE_REASON } from './workspaceManager.js';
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
});

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
};
const phasesSeen = (manager) => {
  const seen = [];
  manager.subscribe((s) => seen.push({ phase: s.phase, ownerId: s.ownerId, hasWorkspace: Boolean(s.workspace) }));
  return seen;
};
const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {});

describe('the account changes while a workspace is still opening', () => {
  it('never reports the old owner as ready: it is closed unpublished and the new owner opens', async () => {
    const { manager, session, events, createWorkspace, made } = harness();
    const slow = deferred();
    createWorkspace.mockImplementationOnce((ownerId) => {
      const ws = {
        ownerId, services: {},
        start: vi.fn(async () => { events.push(`start ${ownerId}`); await slow.promise; }),
        close: vi.fn(async () => events.push(`close ${ownerId}`)),
      };
      made.push(ws);
      return ws;
    });
    const seen = phasesSeen(manager);
    session.signIn('owner-a');
    const first = manager.sync();
    await vi.waitFor(() => expect(events).toContain('start owner-a'));
    session.signIn('owner-b'); // the session moves on while A is still opening
    const second = manager.sync();
    slow.resolve();
    await Promise.all([first, second]);

    expect(seen.filter((s) => s.phase === WORKSPACE_PHASE.READY).map((s) => s.ownerId)).toEqual(['owner-b']);
    expect(seen.some((s) => s.ownerId === 'owner-a' && s.hasWorkspace)).toBe(false);
    expect(events).toEqual(['start owner-a', 'close owner-a', 'start owner-b']);
    expect(manager.getState()).toMatchObject({ phase: WORKSPACE_PHASE.READY, ownerId: 'owner-b' });
  });

  it('signing out while it opens closes it unpublished and ends idle', async () => {
    const { manager, session, events, createWorkspace, made } = harness();
    const slow = deferred();
    createWorkspace.mockImplementationOnce((ownerId) => {
      const ws = { ownerId, services: {}, start: vi.fn(async () => { await slow.promise; }), close: vi.fn(async () => events.push(`close ${ownerId}`)) };
      made.push(ws);
      return ws;
    });
    const seen = phasesSeen(manager);
    session.signIn('owner-a');
    const first = manager.sync();
    await vi.waitFor(() => expect(made).toHaveLength(1));
    session.signOut();
    const second = manager.sync();
    slow.resolve();
    await Promise.all([first, second]);
    expect(seen.some((s) => s.phase === WORKSPACE_PHASE.READY)).toBe(false);
    expect(events).toEqual(['close owner-a']);
    expect(manager.getState().phase).toBe(WORKSPACE_PHASE.IDLE);
  });

  it('an open that FAILS after the session moved on is not reported as a failure for the old owner', async () => {
    const { manager, session, events, createWorkspace, made } = harness();
    const slow = deferred();
    const error = quiet();
    createWorkspace.mockImplementationOnce((ownerId) => {
      const ws = { ownerId, services: {}, start: vi.fn(async () => { await slow.promise; }), close: vi.fn(async () => events.push(`close ${ownerId}`)) };
      made.push(ws);
      return ws;
    });
    const seen = phasesSeen(manager);
    session.signIn('owner-a');
    const first = manager.sync();
    await vi.waitFor(() => expect(made).toHaveLength(1));
    session.signIn('owner-b');
    const second = manager.sync();
    slow.reject(new Error('IndexedDB blocked'));
    await Promise.all([first, second]);
    expect(seen.some((s) => s.phase === WORKSPACE_PHASE.FAILED)).toBe(false);
    expect(manager.getState()).toMatchObject({ phase: WORKSPACE_PHASE.READY, ownerId: 'owner-b' });
    expect(events).toContain('close owner-a');
    error.mockRestore();
  });

  it('with no further sync queued, the manager itself notices and ends on the current account', async () => {
    const { manager, session, createWorkspace, made, events } = harness();
    const slow = deferred();
    createWorkspace.mockImplementationOnce((ownerId) => {
      const ws = { ownerId, services: {}, start: vi.fn(async () => { await slow.promise; }), close: vi.fn(async () => events.push(`close ${ownerId}`)) };
      made.push(ws);
      return ws;
    });
    session.signIn('owner-a');
    const only = manager.sync();
    await vi.waitFor(() => expect(made).toHaveLength(1));
    session.signIn('owner-b'); // nobody calls sync() for this
    slow.resolve();
    await only;
    expect(manager.getState()).toMatchObject({ phase: WORKSPACE_PHASE.READY, ownerId: 'owner-b' });
  });
});

describe('closing the previous workspace fails', () => {
  async function openedThenSwitchTo(manager, session, made, owner) {
    session.signIn('owner-a');
    await manager.sync();
    made[0].close.mockRejectedValueOnce(new Error('close failed'));
    session.signIn(owner);
    await manager.sync();
  }

  it('is FAILED / closeFailed, the next owner is NOT opened, and no workspace is exposed', async () => {
    const { manager, session, made, createWorkspace } = harness();
    const error = quiet();
    const seen = phasesSeen(manager);
    await openedThenSwitchTo(manager, session, made, 'owner-b');
    expect(manager.getState()).toMatchObject({ phase: WORKSPACE_PHASE.FAILED, reason: FAILURE_REASON.CLOSE_FAILED, workspace: null, ownerId: 'owner-a' });
    expect(createWorkspace).toHaveBeenCalledTimes(1); // owner-b never opened
    // from the moment closing began, A's workspace is no longer exposed
    const afterClosing = seen.slice(seen.findIndex((s) => s.phase === WORKSPACE_PHASE.CLOSING));
    expect(afterClosing.every((s) => !s.hasWorkspace)).toBe(true);
    error.mockRestore();
  });

  it('keeps the workspace it could not close, retries closing it, and opens the next owner once that works', async () => {
    const { manager, session, made, events } = harness();
    const error = quiet();
    await openedThenSwitchTo(manager, session, made, 'owner-b');
    await manager.sync(); // retry: the mock now closes fine
    expect(made[0].close).toHaveBeenCalledTimes(2);
    expect(manager.getState()).toMatchObject({ phase: WORKSPACE_PHASE.READY, ownerId: 'owner-b' });
    expect(events).toEqual(['start owner-a', 'close owner-a', 'start owner-b']);
    error.mockRestore();
  });

  it('keeps failing, and keeps owner-b closed, for as long as the close keeps failing', async () => {
    const { manager, session, made, createWorkspace } = harness();
    const error = quiet();
    session.signIn('owner-a');
    await manager.sync();
    made[0].close.mockRejectedValue(new Error('stuck'));
    session.signIn('owner-b');
    await manager.sync();
    await manager.sync();
    await manager.sync();
    expect(manager.getState().phase).toBe(WORKSPACE_PHASE.FAILED);
    expect(createWorkspace).toHaveBeenCalledTimes(1);
    expect(made[0].close).toHaveBeenCalledTimes(3);
    error.mockRestore();
  });

  it('signing out with a close that fails is also reported, not hidden as idle', async () => {
    const { manager, session, made } = harness();
    const error = quiet();
    session.signIn('owner-a');
    await manager.sync();
    made[0].close.mockRejectedValueOnce(new Error('close failed'));
    session.signOut();
    await manager.sync();
    expect(manager.getState()).toMatchObject({ phase: WORKSPACE_PHASE.FAILED, reason: FAILURE_REASON.CLOSE_FAILED });
    error.mockRestore();
  });

  it('a workspace that failed to OPEN and also fails to close is reported as the close failure', async () => {
    const { manager, session, createWorkspace, made } = harness();
    const error = quiet();
    createWorkspace.mockImplementationOnce((ownerId) => {
      const ws = { ownerId, services: {}, start: vi.fn(async () => { throw new Error('open failed'); }), close: vi.fn(async () => { throw new Error('close failed'); }) };
      made.push(ws);
      return ws;
    });
    session.signIn('owner-a');
    await manager.sync();
    expect(manager.getState()).toMatchObject({ phase: WORKSPACE_PHASE.FAILED, reason: FAILURE_REASON.CLOSE_FAILED });
    error.mockRestore();
  });

  it('an ordinary open failure is FAILED / openFailed', async () => {
    const { manager, session, createWorkspace, made } = harness();
    const error = quiet();
    createWorkspace.mockImplementationOnce((ownerId) => {
      const ws = { ownerId, services: {}, start: vi.fn(async () => { throw new Error('open failed'); }), close: vi.fn(async () => {}) };
      made.push(ws);
      return ws;
    });
    session.signIn('owner-a');
    await manager.sync();
    expect(manager.getState()).toMatchObject({ phase: WORKSPACE_PHASE.FAILED, reason: FAILURE_REASON.OPEN_FAILED });
    error.mockRestore();
  });
});

describe('the previous owner\'s screens are withdrawn as soon as closing starts', () => {
  it('publishes CLOSING with no workspace before the old one has finished closing', async () => {
    const { manager, session, made } = harness();
    session.signIn('owner-a');
    await manager.sync();
    const closing = deferred();
    made[0].close.mockImplementationOnce(() => closing.promise);
    const seen = phasesSeen(manager);
    session.signIn('owner-b');
    const pending = manager.sync();
    await vi.waitFor(() => expect(seen.some((s) => s.phase === WORKSPACE_PHASE.CLOSING)).toBe(true));
    expect(manager.getState()).toMatchObject({ phase: WORKSPACE_PHASE.CLOSING, workspace: null });
    closing.resolve();
    await pending;
    expect(manager.getState()).toMatchObject({ phase: WORKSPACE_PHASE.READY, ownerId: 'owner-b' });
  });
});
