// Sync mutation trigger (issue #41), unit level: real Dexie over fake-indexeddb, a
// stand-in drainer. Pins WHEN a drain is requested (only after a commit, once per
// transaction, never while offline), that drains never overlap, that the
// single-flight gap is closed without ever looping on a failing server, and that it
// can be torn down. The end-to-end behavior (real repositories, real drainer, a fake
// server) is in syncMutationTrigger.integration.test.js.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createDatabase } from '../db/schema.js';
import { registerMutationSyncTrigger } from './syncMutationTrigger.js';

const ok = (processed = 0) => ({ processed, failed: 0, stopped: false, reason: null });
const stopped = () => ({ processed: 0, failed: 0, stopped: true, reason: 'TRANSIENT' });

let db;
let unsubscribe;

beforeEach(() => {
  db = createDatabase();
  unsubscribe = null;
});
afterEach(async () => {
  unsubscribe?.();
  // A run that has just emptied the queue is still doing its last "anything
  // pending?" read; let it finish before the database is closed under it.
  await new Promise((resolve) => setTimeout(resolve, 40));
  if (db.isOpen()) db.close();
  await db.delete();
});

function row(entityId, status = 'pending') {
  return { entityType: 'product', entityId, operation: 'upsert', payload: {}, clientId: `c-${entityId}`, attempts: 0, status, createdAt: new Date().toISOString(), lastError: null };
}

// A drainer that completes every pending row, like the real one does.
function clearingDrainer() {
  const drainer = {
    calls: 0,
    active: 0,
    maxActive: 0,
    drain: vi.fn(async () => {
      drainer.calls += 1;
      drainer.active += 1;
      drainer.maxActive = Math.max(drainer.maxActive, drainer.active);
      try {
        await new Promise((resolve) => setTimeout(resolve, 5));
        const pending = await db.syncQueue.where('status').equals('pending').toArray();
        await db.syncQueue.bulkDelete(pending.map((r) => r.localId));
        return ok(pending.length);
      } finally {
        drainer.active -= 1;
      }
    })
  };
  return drainer;
}

const settle = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));

describe('when a drain is requested', () => {
  it('after a committed queue entry, once', async () => {
    const drainer = clearingDrainer();
    unsubscribe = registerMutationSyncTrigger({ db, syncDrainer: drainer });
    await db.syncQueue.add(row('a'));
    await vi.waitFor(() => expect(drainer.calls).toBe(1));
    await settle();
    expect(drainer.calls).toBe(1);
    expect(await db.syncQueue.count()).toBe(0);
  });

  it('not before the commit: the drain starts only after the transaction has completed', async () => {
    const seenInsideTransaction = [];
    const drainer = clearingDrainer();
    unsubscribe = registerMutationSyncTrigger({ db, syncDrainer: drainer });
    await db.transaction('rw', db.syncQueue, async () => {
      await db.syncQueue.add(row('a'));
      // Only IndexedDB work between here and the end: anything else would let the
      // transaction commit early. If the drain were requested when the row was
      // written, rather than when the transaction commits, it would already have run.
      await db.syncQueue.count();
      await db.syncQueue.count();
      seenInsideTransaction.push(drainer.calls);
    });
    expect(seenInsideTransaction).toEqual([0]);
    await vi.waitFor(() => expect(drainer.calls).toBe(1));
  });

  it('one transaction that adds several entries (a stock event adds two) requests one drain', async () => {
    const drainer = clearingDrainer();
    unsubscribe = registerMutationSyncTrigger({ db, syncDrainer: drainer });
    await db.transaction('rw', db.syncQueue, async () => {
      await db.syncQueue.add(row('a'));
      await db.syncQueue.add(row('b'));
      await db.syncQueue.add(row('c'));
    });
    await vi.waitFor(() => expect(drainer.calls).toBe(1));
    await settle();
    expect(drainer.calls).toBe(1);
    expect(await db.syncQueue.count()).toBe(0);
  });

  it('never for a transaction that rolled back: it wrote no entry and drains nothing', async () => {
    const drainer = clearingDrainer();
    unsubscribe = registerMutationSyncTrigger({ db, syncDrainer: drainer });
    await expect(
      db.transaction('rw', db.syncQueue, async () => {
        await db.syncQueue.add(row('a'));
        throw new Error('the mutation failed half way');
      })
    ).rejects.toThrow('half way');
    await settle();
    expect(drainer.calls).toBe(0);
    expect(await db.syncQueue.count()).toBe(0);
  });

  it('not while the browser reports offline: the entry stays queued', async () => {
    const drainer = clearingDrainer();
    unsubscribe = registerMutationSyncTrigger({ db, syncDrainer: drainer, isOnline: () => false });
    await db.syncQueue.add(row('a'));
    await settle();
    expect(drainer.calls).toBe(0);
    expect(await db.syncQueue.count()).toBe(1);
  });

  it('is asked again for every later commit', async () => {
    const drainer = clearingDrainer();
    unsubscribe = registerMutationSyncTrigger({ db, syncDrainer: drainer });
    await db.syncQueue.add(row('a'));
    await vi.waitFor(() => expect(drainer.calls).toBe(1));
    await settle();
    await db.syncQueue.add(row('b'));
    await vi.waitFor(() => expect(drainer.calls).toBe(2));
  });
});

describe('drains never overlap, and nothing committed is left behind', () => {
  it('a commit during an in-flight drain does not start a second drain, and is drained straight after', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const drainer = clearingDrainer();
    const real = drainer.drain.getMockImplementation();
    let first = true;
    drainer.drain.mockImplementation(async () => {
      if (first) {
        first = false;
        drainer.active += 1;
        drainer.maxActive = Math.max(drainer.maxActive, drainer.active);
        // Processes only what exists NOW, then waits: a later commit is not seen.
        const snapshot = await db.syncQueue.where('status').equals('pending').toArray();
        drainer.calls += 1; // counted once the snapshot is taken, so the test can wait on it
        await gate;
        await db.syncQueue.bulkDelete(snapshot.map((r) => r.localId));
        drainer.active -= 1;
        return ok(snapshot.length);
      }
      return real();
    });
    unsubscribe = registerMutationSyncTrigger({ db, syncDrainer: drainer });

    await db.syncQueue.add(row('a'));
    await vi.waitFor(() => expect(drainer.calls).toBe(1));
    await db.syncQueue.add(row('b')); // commits while the first drain is in flight
    await settle();
    expect(drainer.calls).toBe(1); // no second drain started on top of it
    release();

    await vi.waitFor(async () => expect(await db.syncQueue.count()).toBe(0));
    expect(drainer.calls).toBe(2);
    expect(drainer.maxActive).toBe(1);
  });

  it('closes the single-flight gap: a drain that finished normally but missed an entry is followed by another', async () => {
    // The real drainer hands a caller that arrives in the last instant of a drain
    // that bundle's result, so the late entry is never looked at. Simulated: the
    // first drain "finishes normally" without touching the entry that is pending.
    let missed = true;
    const drainer = clearingDrainer();
    const real = drainer.drain.getMockImplementation();
    drainer.drain.mockImplementation(async () => {
      if (missed) {
        missed = false;
        drainer.calls += 1;
        return ok(0);
      }
      return real();
    });
    unsubscribe = registerMutationSyncTrigger({ db, syncDrainer: drainer });
    await db.syncQueue.add(row('late'));
    await vi.waitFor(async () => expect(await db.syncQueue.count()).toBe(0));
    expect(drainer.calls).toBe(2);
  });

  it('does NOT loop on a failing server: a drain stopped by a failure is not retried in a tight loop', async () => {
    const drainer = { drain: vi.fn(async () => stopped()) };
    unsubscribe = registerMutationSyncTrigger({ db, syncDrainer: drainer });
    await db.syncQueue.add(row('a'));
    await vi.waitFor(() => expect(drainer.drain).toHaveBeenCalledTimes(1));
    await settle(80);
    expect(drainer.drain).toHaveBeenCalledTimes(1);
    expect(await db.syncQueue.count()).toBe(1); // still queued, for the next trigger
  });

  it('a commit that arrives while a drain is stopping by failure is still retried once, not forever', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const drainer = {
      drain: vi.fn(async () => {
        await gate;
        return stopped();
      })
    };
    unsubscribe = registerMutationSyncTrigger({ db, syncDrainer: drainer });
    await db.syncQueue.add(row('a'));
    await vi.waitFor(() => expect(drainer.drain).toHaveBeenCalledTimes(1));
    await db.syncQueue.add(row('b'));
    release();
    await settle(80);
    // A stopped drain ends the run; the next commit, reconnect or startup retries.
    expect(drainer.drain).toHaveBeenCalledTimes(1);
  });

  it('is bounded: a drainer that never clears the queue is called a limited number of times, not forever', async () => {
    const drainer = { drain: vi.fn(async () => ok(0)) };
    unsubscribe = registerMutationSyncTrigger({ db, syncDrainer: drainer });
    await db.syncQueue.add(row('stuck'));
    await vi.waitFor(() => expect(drainer.drain).toHaveBeenCalled());
    await settle(150);
    expect(drainer.drain.mock.calls.length).toBeLessThanOrEqual(5);
    expect(drainer.drain.mock.calls.length).toBeGreaterThan(1);
  });

  it('after a run ends, the next commit starts a fresh one', async () => {
    const drainer = clearingDrainer();
    unsubscribe = registerMutationSyncTrigger({ db, syncDrainer: drainer });
    for (let i = 0; i < 3; i += 1) {
      await db.syncQueue.add(row(`e${i}`));
      await vi.waitFor(async () => expect(await db.syncQueue.count()).toBe(0));
      await settle(15);
    }
    expect(drainer.calls).toBe(3);
    expect(drainer.maxActive).toBe(1);
  });
});

describe('lifecycle', () => {
  it('the returned function removes the trigger', async () => {
    const drainer = clearingDrainer();
    const off = registerMutationSyncTrigger({ db, syncDrainer: drainer });
    off();
    await db.syncQueue.add(row('a'));
    await settle();
    expect(drainer.calls).toBe(0);
    expect(await db.syncQueue.count()).toBe(1);
  });

  it('requires a database and a drainer', () => {
    expect(() => registerMutationSyncTrigger({ syncDrainer: {} })).toThrow(TypeError);
    expect(() => registerMutationSyncTrigger({ db })).toThrow(TypeError);
  });
});
