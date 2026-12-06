// Two tabs, one IndexedDB queue (#33A review). Each tab is a separate Dexie
// connection with its own lifecycle and drainer; only the executor (what "sends") is a
// stand-in, so the ORDER in which entries are sent can be observed. The lock manager is
// a fake with the Web Locks semantics that matter: one holder at a time, FIFO, and
// released when the holder's page goes away.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createDatabase } from '../db/schema.js';
import { createSyncQueueLifecycle } from './syncQueueLifecycle.js';
import { createSyncDrainer } from './syncDrainer.js';
import { SYNC_OUTCOME } from './syncEntryExecutor.js';
import { createWebLocksRunExclusive } from './drainLock.js';

function fakeLockManager() {
  const waiting = [];
  let held = false;
  let releaseHolder = null;
  function next() {
    if (held || waiting.length === 0) return;
    held = true;
    const { callback, resolve, reject } = waiting.shift();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      held = false;
      next();
    };
    releaseHolder = release;
    Promise.resolve()
      .then(() => callback({}))
      .then((value) => { release(); resolve(value); }, (error) => { release(); reject(error); });
  }
  return {
    request: (_name, callback) => new Promise((resolve, reject) => { waiting.push({ callback, resolve, reject }); next(); }),
    // The holder's page was closed: the browser releases the lock without the task finishing.
    abandonHolder: () => releaseHolder?.()
  };
}

const settle = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));
const row = (overrides) => ({
  operation: 'upsert', clientId: `c-${Math.random()}`, attempts: 0, status: 'pending',
  createdAt: '2026-09-10T10:00:00.000Z', lastError: null, ...overrides
});

let dbA;
let dbB;
beforeEach(async () => {
  dbA = createDatabase();
  dbB = createDatabase();
  await dbA.open();
  await dbB.open();
  // A new product made offline, with stock added: its create must reach the server first.
  await dbA.syncQueue.add(row({ entityType: 'product', entityId: 'p1', isCreate: true, payload: { id: 'p1', name: 'Parle-G', createdAt: 'x', fieldMutations: {} } }));
  await dbA.syncQueue.add(row({ entityType: 'stockEvent', entityId: 'e1', payload: { productId: 'p1', type: 'ADD', quantity: 4 } }));
});
afterEach(async () => {
  dbA.close();
  dbB.close();
  await createDatabase().delete();
});

// An executor that records what is sent, and holds the product create until released.
function tab(db, { runExclusive, gate }) {
  const sends = [];
  const executor = {
    executeSyncEntry: async (entry) => {
      sends.push(entry.entityType);
      if (gate && entry.entityType === 'product') await gate.promise;
      return { kind: SYNC_OUTCOME.SUCCESS, response: {} };
    }
  };
  const drainer = createSyncDrainer({ syncQueueLifecycle: createSyncQueueLifecycle(db), syncEntryExecutor: executor, runExclusive });
  return { sends, drainer };
}
const gateOf = () => {
  let open;
  const promise = new Promise((resolve) => { open = resolve; });
  return { promise, open };
};

describe('two tabs draining one queue', () => {
  it('with the lock, the second tab waits: the stock event is not sent while the create is still in flight', async () => {
    const locks = fakeLockManager();
    const runExclusive = createWebLocksRunExclusive(locks);
    const gate = gateOf();
    const a = tab(dbA, { runExclusive, gate });
    const b = tab(dbB, { runExclusive });

    const drainA = a.drainer.drain();
    await settle(); // A has claimed the create and is "sending" it
    expect((await dbA.syncQueue.get(1)).status).toBe('processing');

    const drainB = b.drainer.drain();
    await settle();
    expect(b.sends).toEqual([]); // B is waiting for its turn, and sent nothing
    expect(a.sends).toEqual(['product']);

    gate.open();
    await Promise.all([drainA, drainB]);
    expect(a.sends).toEqual(['product', 'stockEvent']); // in the original order
    expect(b.sends).toEqual([]);
    expect(await dbA.syncQueue.count()).toBe(0);
  });

  it('a tab closed mid-send releases the lock; the other tab recovers the entry and delivers everything in order', async () => {
    const locks = fakeLockManager();
    const runExclusive = createWebLocksRunExclusive(locks);
    const a = tab(dbA, { runExclusive, gate: gateOf() }); // the gate never opens: this tab is gone
    const b = tab(dbB, { runExclusive });

    void a.drainer.drain();
    await settle();
    expect((await dbA.syncQueue.get(1)).status).toBe('processing');

    const drainB = b.drainer.drain();
    await settle();
    expect(b.sends).toEqual([]); // still waiting while A holds the lock

    locks.abandonHolder(); // A's page closes
    await drainB;
    expect(b.sends).toEqual(['product', 'stockEvent']); // at-least-once: the create is sent again, then the event
    expect(await dbA.syncQueue.count()).toBe(0);
  });
});
