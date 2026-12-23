// Issue #41, end to end: a REAL local mutation (real services and repositories over
// fake-indexeddb) writes a queue entry, the mutation trigger requests a drain, the
// REAL drainer and executor send it, and only `fetch` is faked, by a small server
// that records what it receives. Covers the five acceptance scenarios:
//
//   1. an online mutation drains by itself, with no reload;
//   2. several mutations drain in order, and the server ends up correct;
//   3. an offline mutation stays queued and the existing 'online' trigger drains it;
//   4. a queued mutation survives a closed tab, and startup drains it without
//      creating a duplicate;
//   5. a failing server leaves the mutation recoverable, never marked complete.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createDatabase } from '../db/schema.js';
import { createProductRepository } from '../repositories/productRepository.js';
import { createClassificationRepository } from '../repositories/classificationRepository.js';
import { createProductService } from '../../services/productService.js';
import { createStockEventService } from '../../services/stockEventService.js';
import { createStockEventRepository } from '../repositories/stockEventRepository.js';
import { createSyncQueueLifecycle } from './syncQueueLifecycle.js';
import { createSyncEntryExecutor } from './syncEntryExecutor.js';
import { createSyncDrainer } from './syncDrainer.js';
import { createSessionStore } from '../../auth/sessionStore.js';
import { createAuthClient } from '../../auth/authClient.js';
import { createAuthManager, AUTH_STATUS } from '../../auth/authManager.js';
import { createApiClient } from '../../auth/apiClient.js';
import { registerMutationSyncTrigger } from './syncMutationTrigger.js';
import { registerConnectivitySyncTrigger, triggerStartupSync } from './syncTriggers.js';

const BASE_URL = 'https://api.example.com';
const ROUTE = { product: 'products', stockEvent: 'stock-events' };

// Composes what main.jsx composes, over a given Dexie instance.
function composeApp(db, { isOnline = () => true, withMutationTrigger = true } = {}) {
  const sessionStore = createSessionStore(db);
  const authManager = createAuthManager({ sessionStore, authClient: createAuthClient(BASE_URL) });
  const apiClient = createApiClient({ authManager, baseUrl: BASE_URL });
  const syncQueueLifecycle = createSyncQueueLifecycle(db);
  const syncDrainer = createSyncDrainer({ allowUnlocked: true, syncQueueLifecycle, syncEntryExecutor: createSyncEntryExecutor({ apiClient }) });
  const productRepository = createProductRepository(db);
  const productService = createProductService(productRepository, createClassificationRepository(db));
  const stockService = createStockEventService(createStockEventRepository(db), productRepository);
  const off = withMutationTrigger ? registerMutationSyncTrigger({ db, syncDrainer, isOnline }) : () => {};
  return { productRepository, productService, stockService, syncDrainer, syncQueueLifecycle, off };
}

// A fake server. `behavior` decides each response; every request is recorded, and
// what the server "stores" is the bodies it accepted for each path, merged.
function fakeServer(behavior = () => 'ok') {
  const server = { seen: [], stored: new Map(), behavior };
  global.fetch = vi.fn(async (url, init) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(init.body);
    const index = server.seen.length;
    server.seen.push({ method: init.method, path, body });
    const outcome = await server.behavior({ path, body, index });
    if (outcome === 'network') throw new TypeError('Failed to fetch');
    if (outcome === 'ok') {
      // Like the real backend, merge: a sparse body leaves the fields it omits alone.
      server.stored.set(path, { ...(server.stored.get(path) ?? {}), ...body });
      return { ok: true, status: 200, json: () => Promise.resolve({ ok: true }) };
    }
    const status = outcome === 'bad' ? 400 : 503;
    return { ok: false, status, json: () => Promise.resolve({ error: { code: outcome === 'bad' ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR', message: 'nope' } }) };
  });
  return server;
}

// The real backend rejects a `quantity` in a product payload and derives quantity
// from the stock events it receives. The same replay, from what the fake server got.
const serverQuantity = (server, productId) =>
  server.seen
    .filter((r) => r.path.startsWith('/api/stock-events/') && r.body.productId === productId)
    .reduce((quantity, r) => (r.body.type === 'ADD' ? quantity + r.body.quantity : Math.max(0, quantity - r.body.quantity)), 0);

const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};
const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));
const queueRows = (db) => db.syncQueue.orderBy('localId').toArray();
const queueEmpty = (db) => vi.waitFor(async () => expect(await db.syncQueue.count()).toBe(0), { timeout: 3000 });

let db;
let app;
beforeEach(() => {
  db = createDatabase();
});
afterEach(async () => {
  app?.off();
  await settle(40); // let a run that has just emptied the queue finish its last read
  vi.restoreAllMocks();
  delete global.fetch;
  delete globalThis.window;
  if (db.isOpen()) db.close();
  await db.delete();
});

describe('1. an online mutation', () => {
  it('updates local state at once, queues the entry, drains by itself and returns the queue to 0, with no reload', async () => {
    const gate = deferred();
    const server = fakeServer(async () => {
      await gate.promise; // hold the request, so the queued state can be observed
      return 'ok';
    });
    app = composeApp(db);

    const { product } = await app.productService.createProduct({ name: 'Parle-G' });

    // Local state is immediate, whatever the network does.
    expect((await app.productRepository.getById(product.id)).name).toBe('Parle-G');
    // The entry is durably queued and the drain was triggered without any other prompt:
    // the request is in flight and the entry is claimed, not waiting for a reload.
    await vi.waitFor(() => expect(server.seen).toHaveLength(1));
    const [inFlight] = await queueRows(db);
    expect(inFlight.entityId).toBe(product.id);
    expect(inFlight.status).toBe('processing');

    gate.resolve();
    await queueEmpty(db);
    expect(server.seen.map((r) => `${r.method} ${r.path}`)).toEqual([`PUT /api/products/${product.id}`]);
  });
});

describe('2. several mutations while online', () => {
  it('drain automatically, in the order they were queued, and the server ends up with the right state', async () => {
    const gate = deferred();
    const server = fakeServer(async ({ index }) => {
      if (index === 0) await gate.promise; // hold the first, so the rest queue up behind it
      return 'ok';
    });
    app = composeApp(db);

    const { product } = await app.productService.createProduct({ name: 'Parle-G' });
    await app.stockService.addStock({ productId: product.id, quantity: 10 });
    await app.stockService.removeStock({ productId: product.id, quantity: 3 });
    await app.stockService.addStock({ productId: product.id, quantity: 2 });
    const { product: second } = await app.productService.createProduct({ name: 'Good Day' });

    const queued = await queueRows(db);
    expect(queued.length).toBeGreaterThanOrEqual(5);
    const expectedOrder = queued.map((row) => `/api/${ROUTE[row.entityType]}/${row.entityId}`);

    gate.resolve();
    await queueEmpty(db);

    // FIFO: exactly the order in which the mutations were queued, one at a time.
    expect(server.seen.map((r) => r.path)).toEqual(expectedOrder);
    expect(new Set(server.seen.map((r) => r.path)).size).toBeGreaterThan(1);

    // Server state matches local state.
    const local = await app.productRepository.getById(product.id);
    expect(local.quantity).toBe(9);
    expect(serverQuantity(server, product.id)).toBe(9);
    expect(server.stored.get(`/api/products/${product.id}`)).not.toHaveProperty('quantity');
    const events = server.seen.filter((r) => r.path.startsWith('/api/stock-events/'));
    expect(events.map((r) => `${r.body.type}:${r.body.quantity}`)).toEqual(['ADD:10', 'REMOVE:3', 'ADD:2']);
    expect(server.stored.get(`/api/products/${second.id}`).name).toBe('Good Day');
  });

  it('mutations made one after another, with no waiting, never run two drains at once', async () => {
    let active = 0;
    let maxActive = 0;
    const server = fakeServer(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await settle(5);
      active -= 1;
      return 'ok';
    });
    app = composeApp(db);
    const { product } = await app.productService.createProduct({ name: 'Parle-G' });
    for (let i = 0; i < 6; i += 1) await app.stockService.addStock({ productId: product.id, quantity: 1 });
    await queueEmpty(db);
    expect(maxActive).toBe(1);
    expect(server.seen.filter((r) => r.path.startsWith('/api/stock-events/'))).toHaveLength(6);
  });
});

describe('3. an offline mutation', () => {
  it('stays queued with no data lost, and the existing reconnect trigger drains it', async () => {
    globalThis.window = new EventTarget();
    let online = false;
    const server = fakeServer();
    app = composeApp(db, { isOnline: () => online });
    const offConnectivity = registerConnectivitySyncTrigger({ syncDrainer: app.syncDrainer });

    const { product } = await app.productService.createProduct({ name: 'Parle-G' });
    await app.stockService.addStock({ productId: product.id, quantity: 4 });
    await settle(80);

    // Local state is correct, the queue holds everything, nothing was sent.
    expect((await app.productRepository.getById(product.id)).quantity).toBe(4);
    expect((await queueRows(db)).map((r) => r.status)).toEqual(['pending', 'pending', 'pending']);
    expect(server.seen).toHaveLength(0);

    // The network returns: the EXISTING online trigger does the draining.
    online = true;
    globalThis.window.dispatchEvent(new Event('online'));
    await queueEmpty(db);
    expect(server.seen).toHaveLength(3);
    expect(serverQuantity(server, product.id)).toBe(4);
    expect(server.stored.get(`/api/products/${product.id}`).name).toBe('Parle-G');
    offConnectivity();
  });
});

describe('4. a closed tab', () => {
  const signedIn = { restoreSession: async () => {}, getStatus: () => AUTH_STATUS.AUTHENTICATED };

  it('the queue entry survives, reopening finds it, startup drains it, and no duplicate is created', async () => {
    const server = fakeServer();
    // Tab 1: the mutation is queued but never sent (offline), then the tab closes.
    app = composeApp(db, { isOnline: () => false });
    const { product } = await app.productService.createProduct({ name: 'Parle-G' });
    await settle(50);
    expect(server.seen).toHaveLength(0);
    app.off();
    db.close();

    // Tab 2: a brand-new connection to the same persisted database.
    const db2 = createDatabase();
    try {
      const survivors = await queueRows(db2);
      expect(survivors).toHaveLength(1);
      expect(survivors[0]).toMatchObject({ entityId: product.id, status: 'pending' });

      const reopened = composeApp(db2, { withMutationTrigger: false });
      await triggerStartupSync({ authManager: signedIn, syncDrainer: reopened.syncDrainer });

      expect(await db2.syncQueue.count()).toBe(0);
      expect(server.seen.map((r) => `${r.method} ${r.path}`)).toEqual([`PUT /api/products/${product.id}`]); // once
    } finally {
      db2.close();
      await db2.delete();
    }
  });

  it('a tab closed while a request was in flight is recovered by startup, still ONE queue entry, and every attempt carries the same id for the server to deduplicate', async () => {
    const hang = new Promise(() => {}); // the request never answers: the tab is gone
    const server = fakeServer(({ index }) => (index === 0 ? hang : 'ok'));
    app = composeApp(db);
    const { product } = await app.productService.createProduct({ name: 'Parle-G' });
    await vi.waitFor(() => expect(server.seen).toHaveLength(1));
    expect((await queueRows(db))[0].status).toBe('processing'); // claimed, answer never came
    app.off();
    db.close();

    const db2 = createDatabase();
    try {
      expect(await db2.syncQueue.count()).toBe(1); // survived, claimed
      const reopened = composeApp(db2, { withMutationTrigger: false });
      await triggerStartupSync({ authManager: signedIn, syncDrainer: reopened.syncDrainer });

      expect(await db2.syncQueue.count()).toBe(0);
      // The mutation was sent twice (the first answer was lost with the tab), by design:
      // delivery is at-least-once and the server is idempotent on the id.
      expect(server.seen.map((r) => r.path)).toEqual([`/api/products/${product.id}`, `/api/products/${product.id}`]);
      expect(server.seen[1].body.id).toBe(server.seen[0].body.id);
    } finally {
      db2.close();
      await db2.delete();
    }
  });
});

describe('5. a failing server', () => {
  it('a transient failure leaves the entry queued and recoverable, does not loop, and the next mutation delivers both in order', async () => {
    const server = fakeServer(({ index }) => (index === 0 ? 'unavailable' : 'ok'));
    app = composeApp(db);

    const { product: first } = await app.productService.createProduct({ name: 'Parle-G' });
    await vi.waitFor(() => expect(server.seen).toHaveLength(1));
    await settle(120);

    expect(server.seen).toHaveLength(1); // not hammered
    const rows = await queueRows(db);
    expect(rows).toHaveLength(1); // not marked complete, not deleted
    expect(rows[0].entityId).toBe(first.id);
    expect(['pending', 'processing']).toContain(rows[0].status);
    expect((await app.productRepository.getById(first.id)).name).toBe('Parle-G'); // local data intact

    // The next trigger (here, the next mutation) retries, oldest first.
    const { product: second } = await app.productService.createProduct({ name: 'Good Day' });
    await queueEmpty(db);
    expect(server.seen.map((r) => r.path)).toEqual([`/api/products/${first.id}`, `/api/products/${first.id}`, `/api/products/${second.id}`]);
  });

  it('a network error behaves the same: the entry stays queued, and recovers on the next trigger', async () => {
    globalThis.window = new EventTarget();
    let broken = true;
    const server = fakeServer(() => (broken ? 'network' : 'ok'));
    app = composeApp(db);
    const offConnectivity = registerConnectivitySyncTrigger({ syncDrainer: app.syncDrainer });

    const { product } = await app.productService.createProduct({ name: 'Parle-G' });
    await vi.waitFor(() => expect(server.seen).toHaveLength(1));
    await settle(100);
    expect(server.seen).toHaveLength(1);
    expect(await db.syncQueue.count()).toBe(1);

    broken = false;
    globalThis.window.dispatchEvent(new Event('online'));
    await queueEmpty(db);
    expect(server.stored.get(`/api/products/${product.id}`).name).toBe('Parle-G');
    offConnectivity();
  });

  it('a permanent rejection is recorded as failed and kept, never deleted as if it had succeeded, and later entries still go', async () => {
    const server = fakeServer(({ index }) => (index === 0 ? 'bad' : 'ok'));
    app = composeApp(db);
    const { product } = await app.productService.createProduct({ name: 'Rejected' });
    await vi.waitFor(() => expect(server.seen).toHaveLength(1));
    await vi.waitFor(async () => expect((await queueRows(db))[0]?.status).toBe('failed'));

    const { product: next } = await app.productService.createProduct({ name: 'Accepted' });
    await vi.waitFor(async () => expect((await queueRows(db)).map((r) => [r.entityId, r.status])).toEqual([[product.id, 'failed']]));
    expect(server.stored.has(`/api/products/${next.id}`)).toBe(true);
    expect(server.stored.has(`/api/products/${product.id}`)).toBe(false);
    expect(server.seen.filter((r) => r.path === `/api/products/${product.id}`)).toHaveLength(1); // a failed entry is not retried
  });
});
