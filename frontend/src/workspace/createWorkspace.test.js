import { describe, it, expect, afterEach, vi } from 'vitest';
import { createWorkspace } from './createWorkspace.js';
import { ownerDatabaseName, createOwnerDatabase } from '../data/db/ownerSchema.js';
import { createFakeSession, createFakeApiClient } from '../../tests/helpers/fakeSession.js';
import { createFakeLocks } from '../../tests/helpers/fakeLocks.js';
import Dexie from 'dexie';

const made = [];
const owners = new Set();
afterEach(async () => {
  for (const ws of made.splice(0)) await ws.close();
  for (const id of owners) await Dexie.delete(ownerDatabaseName(id));
  owners.clear();
  vi.restoreAllMocks();
});

function setup(ownerId = 'owner-a', apiOptions, locks = createFakeLocks()) {
  const session = createFakeSession();
  const apiClient = createFakeApiClient(session, apiOptions);
  const workspace = createWorkspace({ ownerId, authManager: session.authManager, apiClient, locks });
  made.push(workspace);
  owners.add(ownerId);
  return { session, apiClient, workspace };
}
const addEntry = (db, n) =>
  db.syncQueue.add({
    entityType: 'category', operation: 'upsert', entityId: `cat-${n}`, clientId: 'c',
    payload: { id: `cat-${n}`, name: `C${n}` }, attempts: 0, status: 'pending',
    createdAt: `2026-09-11T10:00:0${n}.000Z`, lastError: null,
  });

describe('createWorkspace', () => {
  it('requires a valid owner id and the device services', () => {
    const session = createFakeSession();
    const apiClient = createFakeApiClient(session);
    expect(() => createWorkspace({ ownerId: '../x', authManager: session.authManager, apiClient })).toThrow(TypeError);
    expect(() => createWorkspace({ ownerId: 'a', apiClient })).toThrow(TypeError);
    expect(() => createWorkspace({ ownerId: 'a', authManager: session.authManager })).toThrow(TypeError);
  });

  it('works on the owner\'s own database, and exposes the services the screens use', async () => {
    const { workspace } = setup('owner-a');
    expect(workspace.ownerId).toBe('owner-a');
    expect(workspace.db.name).toBe(ownerDatabaseName('owner-a'));
    expect(Object.keys(workspace.services).sort()).toEqual([
      'classificationRepository', 'classificationService', 'productService', 'stockEventService', 'syncDrainer', 'syncStatus',
    ]);
  });

  it('adds the starting lists to this owner\'s database once, in the background', async () => {
    const { workspace } = setup('owner-a');
    await workspace.start();
    await vi.waitFor(async () => expect(await workspace.db.categories.count()).toBeGreaterThan(0));
    expect(await workspace.db.settings.count()).toBe(1);
    const entries = await workspace.db.syncQueue.count();
    expect(entries).toBeGreaterThan(0);
  });

  it('two owners\' workspaces see only their own data', async () => {
    const a = setup('owner-a');
    const b = setup('owner-b');
    await a.workspace.start();
    await b.workspace.start();
    await a.workspace.services.productService.createProduct({ name: 'Only A' });
    expect(await a.workspace.services.productService.listProducts()).toHaveLength(1);
    expect(await b.workspace.services.productService.listProducts()).toHaveLength(0);
  });

  describe('sending the queue', () => {
    it('signed in as the owner: drains the owner\'s queue, under their session', async () => {
      const { workspace, session, apiClient } = setup('owner-a');
      await workspace.start();
      await addEntry(workspace.db, 1);
      await workspace.db.syncQueue.where('entityId').notEqual('cat-1').delete(); // only ours, not the seeded defaults
      session.signIn('owner-a');
      await vi.waitFor(() => expect(apiClient.requests.some((r) => r.path.includes('cat-1'))).toBe(true));
      expect(new Set(apiClient.requests.map((r) => r.sentAs))).toEqual(new Set(['owner-a']));
    });

    it('signed in as a DIFFERENT owner: nothing is sent, and the queue is untouched', async () => {
      const { workspace, session, apiClient } = setup('owner-a');
      await workspace.start();
      await vi.waitFor(async () => expect(await workspace.db.syncQueue.count()).toBeGreaterThan(0));
      const before = await workspace.db.syncQueue.toArray();
      session.signIn('owner-b');
      const result = await workspace.services.syncDrainer.drain();
      expect(result).toMatchObject({ stopped: true, reason: 'signedOut' });
      expect(apiClient.requests).toEqual([]);
      expect(await workspace.db.syncQueue.toArray()).toEqual(before);
    });

    it('not signed in (offline start): nothing is sent', async () => {
      const { workspace, apiClient } = setup('owner-a');
      await workspace.start();
      await addEntry(workspace.db, 1);
      const result = await workspace.services.syncDrainer.drain();
      expect(result).toMatchObject({ stopped: true, reason: 'signedOut' });
      expect(apiClient.requests).toEqual([]);
    });

    it('signing in as the owner after an offline start drains by itself', async () => {
      const { workspace, session, apiClient } = setup('owner-a');
      await workspace.start();
      await addEntry(workspace.db, 1);
      expect(apiClient.requests).toEqual([]);
      session.signIn('owner-a');
      await vi.waitFor(() => expect(apiClient.requests.length).toBeGreaterThan(0));
    });

    it('already signed in as the owner when it opens: drains once on start', async () => {
      const session = createFakeSession();
      session.signIn('owner-a');
      const apiClient = createFakeApiClient(session);
      const workspace = createWorkspace({ ownerId: 'owner-a', authManager: session.authManager, apiClient, locks: createFakeLocks() });
      made.push(workspace); owners.add('owner-a');
      await workspace.start();
      await addEntry(workspace.db, 1);
      await vi.waitFor(() => expect(apiClient.requests.length).toBeGreaterThan(0));
    });
  });

  describe('Web Locks', () => {
    it('reports whether they are available right now, and uses this owner\'s lock name', async () => {
      const locks = createFakeLocks();
      const { workspace, session } = setup('owner-a', undefined, locks);
      session.signIn('owner-a');
      expect(workspace.crossTabLocking).toBe(true);
      await workspace.start();
      await addEntry(workspace.db, 1);
      await workspace.services.syncDrainer.drain();
      expect(new Set(locks.granted)).toEqual(new Set(['shopstock-sync-drain:owner-a']));
    });

    it('without them: nothing is claimed, recovered or sent, the result says why, and the warning is actionable and said once', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { workspace, session, apiClient } = setup('owner-a', undefined, null);
      session.signIn('owner-a');
      expect(workspace.crossTabLocking).toBe(false);
      await workspace.start();
      await workspace.db.syncQueue.clear();
      await addEntry(workspace.db, 1);
      await workspace.db.syncQueue.add({ // an entry a closed tab left half-sent: a drain would reset it to pending
        entityType: 'category', operation: 'upsert', entityId: 'cat-stuck', clientId: 'c',
        payload: { id: 'cat-stuck', name: 'S' }, attempts: 1, status: 'processing', createdAt: 'x', lastError: null,
      });
      const before = await workspace.db.syncQueue.orderBy('localId').toArray();
      for (let i = 0; i < 3; i++) {
        expect(await workspace.services.syncDrainer.drain()).toEqual({ processed: 0, failed: 0, stopped: true, reason: 'lockUnavailable' });
      }
      expect(apiClient.requests).toEqual([]);
      expect(await workspace.db.syncQueue.orderBy('localId').toArray()).toEqual(before); // byte for byte, 'processing' included
      const messages = warn.mock.calls.map((c) => c[0]).filter((m) => /Web Locks/.test(m));
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatch(/saved on this device/);
      expect(messages[0]).toMatch(/Chrome, Edge, Firefox or Safari/);
    });

    it('without them, signing in and saving changes do not send anything either: every trigger is closed', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { workspace, session, apiClient } = setup('owner-a', undefined, null);
      await workspace.start();
      session.signIn('owner-a'); // the sign-in trigger
      await workspace.services.productService.createProduct({ name: 'Saved offline-ish' }); // the mutation trigger
      await new Promise((r) => setTimeout(r, 60));
      expect(apiClient.requests).toEqual([]);
      expect(await workspace.db.syncQueue.count()).toBeGreaterThan(0);
      expect((await workspace.services.productService.listProducts()).map((p) => p.name)).toEqual(['Saved offline-ish']); // the app still works
    });

    it('when the lock request is rejected: nothing is processed, it says so every time, and the next sync tries again', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const locks = createFakeLocks();
      const { workspace, session, apiClient } = setup('owner-a', undefined, locks);
      session.signIn('owner-a');
      locks.failWith = new DOMException('Locks are not allowed here', 'SecurityError'); // from the start, so no trigger can slip a drain through
      await workspace.start();
      await workspace.db.syncQueue.clear();
      await addEntry(workspace.db, 1);
      await workspace.db.syncQueue.add({
        entityType: 'category', operation: 'upsert', entityId: 'cat-stuck', clientId: 'c',
        payload: { id: 'cat-stuck', name: 'S' }, attempts: 1, status: 'processing', createdAt: 'x', lastError: null,
      });
      await new Promise((r) => setTimeout(r, 60)); // let the triggers' own attempts finish
      const before = await workspace.db.syncQueue.orderBy('localId').toArray();
      apiClient.requests.length = 0;
      warn.mockClear();
      for (let i = 0; i < 2; i++) {
        expect(await workspace.services.syncDrainer.drain()).toEqual({ processed: 0, failed: 0, stopped: true, reason: 'lockFailed' });
      }
      expect(apiClient.requests).toEqual([]);
      expect(await workspace.db.syncQueue.orderBy('localId').toArray()).toEqual(before);
      expect(warn.mock.calls.filter((c) => /could not be taken/.test(c[0]))).toHaveLength(2);
      locks.failWith = null;
      expect((await workspace.services.syncDrainer.drain()).stopped).toBe(false);
      expect(apiClient.requests.length).toBeGreaterThan(0);
    });

    it('recovers by itself when Web Locks become available, without recreating the workspace', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      let current = null;
      const session = createFakeSession();
      session.signIn('owner-a');
      const apiClient = createFakeApiClient(session);
      const workspace = createWorkspace({ ownerId: 'owner-a', authManager: session.authManager, apiClient, locks: () => current });
      made.push(workspace); owners.add('owner-a');
      await workspace.start();
      await workspace.db.syncQueue.clear();
      await addEntry(workspace.db, 1);
      expect(workspace.crossTabLocking).toBe(false);
      expect(await workspace.services.syncDrainer.drain()).toMatchObject({ stopped: true, reason: 'lockUnavailable' });
      expect(apiClient.requests).toEqual([]);

      current = createFakeLocks(); // locks appear
      expect(workspace.crossTabLocking).toBe(true);
      expect(await workspace.services.syncDrainer.drain()).toMatchObject({ stopped: false, processed: 1 });
      expect(apiClient.requests).toHaveLength(1);
      expect(await workspace.db.syncQueue.count()).toBe(0);
    });

    it('two tabs of the same account never run competing drains, and every entry is sent once', async () => {
      const locks = createFakeLocks(); // one lock manager: the browser's, shared by both tabs
      let inFlight = 0;
      let maxInFlight = 0;
      const sentOnce = [];
      const session = createFakeSession();
      session.signIn('owner-a');
      const apiClient = createFakeApiClient(session, {
        hold: async (record) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          sentOnce.push(record.path);
          await new Promise((r) => setTimeout(r, 15));
          inFlight -= 1;
        },
      });
      const tab = () => {
        const w = createWorkspace({ ownerId: 'owner-a', authManager: session.authManager, apiClient, locks });
        made.push(w);
        return w;
      };
      owners.add('owner-a');
      const tabA = tab();
      const tabB = tab(); // a second connection to the same database, as a second tab has
      await tabA.start();
      await tabB.start();
      await tabA.db.syncQueue.clear();
      session.signOut(); // add the entries while signed out, so no trigger drains them yet
      for (const n of [1, 2, 3, 4]) await addEntry(tabA.db, n);
      apiClient.requests.length = 0;
      sentOnce.length = 0;
      session.signIn('owner-a'); // both tabs' sign-in triggers fire at once
      await Promise.all([tabA.services.syncDrainer.drain(), tabB.services.syncDrainer.drain(), tabA.services.syncDrainer.drain()]);
      await vi.waitFor(async () => expect(await tabA.db.syncQueue.count()).toBe(0));
      expect(maxInFlight).toBe(1); // never two requests at once, across the two tabs
      expect(locks.maxHeld).toBe(1);
      expect(new Set(sentOnce).size).toBe(sentOnce.length); // no entry sent twice
      expect(sentOnce).toHaveLength(4);
      expect(await tabA.db.syncQueue.count()).toBe(0);
    });
  });

  describe('close', () => {
    it('closes the database, and nothing is sent afterwards, even if the owner signs in', async () => {
      const { workspace, session, apiClient } = setup('owner-a');
      await workspace.start();
      await addEntry(workspace.db, 1);
      await workspace.close();
      expect(workspace.db.isOpen()).toBe(false);
      session.signIn('owner-a');
      await new Promise((r) => setTimeout(r, 30));
      expect(apiClient.requests).toEqual([]);
    });

    it('is safe to call twice, and start() after close() is refused', async () => {
      const { workspace } = setup('owner-a');
      await workspace.start();
      await workspace.close();
      await workspace.close();
      await expect(workspace.start()).rejects.toThrow(/closed/);
    });

    it('a drain that is mid-request finishes that entry and then stops: no further entry is sent', async () => {
      let release;
      const gate = new Promise((r) => (release = r));
      const session = createFakeSession();
      session.signIn('owner-a');
      const apiClient = createFakeApiClient(session, { hold: () => gate });
      const workspace = createWorkspace({ ownerId: 'owner-a', authManager: session.authManager, apiClient, locks: createFakeLocks() });
      made.push(workspace); owners.add('owner-a');
      await workspace.start();
      await workspace.db.syncQueue.clear();
      await addEntry(workspace.db, 1);
      await addEntry(workspace.db, 2);
      await vi.waitFor(() => expect(apiClient.requests).toHaveLength(1)); // first entry is in flight
      const closing = workspace.close();
      release();
      await closing;
      expect(apiClient.requests).toHaveLength(1); // the second was never claimed
      expect(workspace.db.isOpen()).toBe(false);
    });
  });
});

describe('close that fails', () => {
  function failingCloseWorkspace() {
    const session = createFakeSession();
    const apiClient = createFakeApiClient(session);
    let failures = 1;
    const workspace = createWorkspace({
      ownerId: 'owner-a', authManager: session.authManager, apiClient, locks: createFakeLocks(),
      createDb: (ownerId) => {
        const db = createOwnerDatabase(ownerId);
        const realClose = db.close.bind(db);
        db.close = () => {
          if (failures-- > 0) throw new Error('close failed');
          realClose();
        };
        return db;
      },
    });
    made.push(workspace); owners.add('owner-a');
    return { workspace, session, apiClient };
  }

  it('throws, keeps refusing every drain, and a second close() retries and succeeds', async () => {
    const { workspace, session, apiClient } = failingCloseWorkspace();
    await workspace.start();
    await addEntry(workspace.db, 1);
    await expect(workspace.close()).rejects.toThrow('close failed');
    expect(workspace.db.isOpen()).toBe(true); // it really is still open
    session.signIn('owner-a');
    expect(await workspace.services.syncDrainer.drain()).toMatchObject({ stopped: true, reason: 'signedOut' });
    expect(apiClient.requests).toEqual([]);
    await workspace.close(); // retry
    expect(workspace.db.isOpen()).toBe(false);
    await workspace.close(); // and now it is a no-op
  });

  it('still stops its triggers when the database will not close', async () => {
    const { workspace, session, apiClient } = failingCloseWorkspace();
    await workspace.start();
    await addEntry(workspace.db, 1);
    expect(session.listenerCount()).toBe(1);
    await expect(workspace.close()).rejects.toThrow();
    expect(session.listenerCount()).toBe(0); // unregistered even though the database would not close
    session.signIn('owner-a'); // would have drained if the sign-in trigger were still registered
    await new Promise((r) => setTimeout(r, 30));
    expect(apiClient.requests).toEqual([]);
  });
});
