// Phase 6G — real end-to-end: REAL frontend code -> REAL HTTP -> REAL
// Express app -> REAL MongoDB (MongoMemoryReplSet).
//
// NOT EXECUTED IN THE AUTHORING SANDBOX (fastdl.mongodb.org -> 403, so
// MongoMemoryReplSet cannot start). Must be run locally.
//
// Nothing here is mocked. The frontend's production modules are imported
// directly (Dexie over fake-indexeddb, real repositories/services, real
// syncQueueLifecycle/Drainer/Executor, real createSyncRequest, real
// apiClient/authManager/authClient doing a REAL /api/auth/login). Requests
// travel over a real socket to createApp() listening on an ephemeral port.

import '../../frontend/node_modules/fake-indexeddb/auto/index.js';
import { test, describe, before, beforeEach, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/testDb.js';
import { createApp } from '../src/app.js';
import { seedUser } from '../src/scripts/seed.js';
import { Product } from '../src/models/productModel.js';
import { StockEvent } from '../src/models/stockEventModel.js';
import { ProductChangeEvent } from '../src/models/productChangeEventModel.js';
import { Category } from '../src/models/classificationModel.js';

import { createDatabase } from '../../frontend/src/data/db/schema.js';
import { createProductRepository } from '../../frontend/src/data/repositories/productRepository.js';
import { generateId } from '../../frontend/src/domain/shared/ids.js';
import { createClassificationRepository } from '../../frontend/src/data/repositories/classificationRepository.js';
import { createStockEventRepository } from '../../frontend/src/data/repositories/stockEventRepository.js';
import { createProductService } from '../../frontend/src/services/productService.js';
import { createStockEventService } from '../../frontend/src/services/stockEventService.js';
import { createSyncQueueLifecycle } from '../../frontend/src/data/sync/syncQueueLifecycle.js';
import { createSyncEntryExecutor } from '../../frontend/src/data/sync/syncEntryExecutor.js';
import { createSyncDrainer } from '../../frontend/src/data/sync/syncDrainer.js';
import { createWebLocksRunExclusive, drainLockName } from '../../frontend/src/data/sync/drainLock.js';
import { createFakeLocks } from '../../frontend/tests/helpers/fakeLocks.js';
import { createSessionStore } from '../../frontend/src/auth/sessionStore.js';
import { createAuthClient } from '../../frontend/src/auth/authClient.js';
import { createAuthManager } from '../../frontend/src/auth/authManager.js';
import { createApiClient } from '../../frontend/src/auth/apiClient.js';

const CONFIG = { jwtAccessSecret: 'test-secret', jwtAccessExpiresIn: '15m', refreshTokenExpiresInDays: 90 };
const USER = { username: 'shop', password: 'correct-horse-battery' };

describe('Phase 6G — real frontend sync chain against the real backend', () => {
  let server;
  let baseUrl;
  let db;
  let apiClient;
  let authManager;
  let syncDrainer;
  let fakeLocks;
  let productRepository;
  let productService;
  let stockService;
  let classifications;

  before(async () => {
    await connectTestDb();
    server = createApp(CONFIG).listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await disconnectTestDb();
  });

  beforeEach(async () => {
    await clearTestDb();
    await seedUser(USER);

    db = createDatabase();
    const sessionStore = createSessionStore(db);
    authManager = createAuthManager({ sessionStore, authClient: createAuthClient(baseUrl) });
    apiClient = createApiClient({ authManager, baseUrl });
    await authManager.login(USER.username, USER.password); // real /api/auth/login

    // Sync fails closed without Web Locks (PR #72), so this chain gets a real lock path: a lock manager
    // with the specified semantics, and the same runner the application builds from it, named for the
    // account that just signed in (its id read from the real token the real backend issued).
    fakeLocks = createFakeLocks();
    syncDrainer = createSyncDrainer({
      syncQueueLifecycle: createSyncQueueLifecycle(db),
      syncEntryExecutor: createSyncEntryExecutor({ apiClient }),
      runExclusive: createWebLocksRunExclusive(fakeLocks, authManager.getOwnerId()),
    });
    classifications = createClassificationRepository(db);
    productRepository = createProductRepository(db);
    productService = createProductService(productRepository, classifications);
    stockService = createStockEventService(createStockEventRepository(db), productRepository);
  });

  afterEach(async () => {
    if (db.isOpen()) db.close();
    await db.delete();
  });

  const drain = async () => {
    const queued = await db.syncQueue.count();
    const result = await syncDrainer.drain();
    return { queued, result };
  };

  test('every entity type syncs to its real endpoint and persists; ADD -> REMOVE -> reversal -> price change converge correctly', async () => {
    await classifications.create('category', { id: 'cat-1', name: 'Snacks', archived: false, isDefault: false });
    await classifications.create('location', { id: 'loc-1', name: 'Shelf A2', archived: false, isDefault: false });
    await classifications.create('tag', { id: 'tag-1', name: 'popular', archived: false, isDefault: false });
    await classifications.create('unit', { id: 'unit-1', name: 'Packet', archived: false, isDefault: false });

    const { product } = await productService.createProduct({ name: 'Parle-G' });
    await stockService.addStock({ productId: product.id, quantity: 10, costPerUnit: 50 });
    const { event: removed } = await stockService.removeStock({ productId: product.id, quantity: 4 });
    const { event: reversal, errors: revErrors } = await stockService.reverseEvent(removed.id);
    assert.deepEqual(revErrors, []);
    const current = await productRepository.getById(product.id);
    const { errors } = await productService.updateProduct(current, { sellingPrice: 12 });
    assert.deepEqual(errors, []);
    const changeRow = (await db.syncQueue.where('entityType').equals('productChangeEvent').toArray())[0];

    const { queued, result } = await drain();

    assert.deepEqual(result, { processed: queued, failed: 0, stopped: false, reason: null });
    assert.equal(await db.syncQueue.count(), 0);

    // Classifications (real Phase 5C endpoints)
    assert.ok(await Category.findById('cat-1').lean());

    // Product: server-authoritative quantity from StockEvents (10 - 4 + 4), LWW price applied
    const remote = await Product.findById(product.id).lean();
    assert.equal(remote.quantity, 10);
    assert.equal(remote.sellingPrice, 12);
    assert.equal(remote.fieldTimestamps.sellingPrice.eventId, changeRow.entityId);

    // StockEvents: 3 persisted; reversedBy derived by the backend, never synced as its own mutation
    assert.equal(await StockEvent.countDocuments({}), 3);
    assert.equal((await StockEvent.findById(removed.id).lean()).reversedBy, reversal.id);
    assert.equal((await StockEvent.findById(reversal.id).lean()).reversalOf, removed.id);
    assert.equal((await StockEvent.findById(removed.id).lean()).appliedQuantity, 4);

    // ProductChangeEvent: stored without `accepted`; computed true because it IS the current LWW winner
    const rawChange = await ProductChangeEvent.collection.findOne({ _id: changeRow.entityId });
    assert.equal(Object.hasOwn(rawChange, 'accepted'), false);
    const listed = await apiClient.request({ method: 'GET', path: `/api/product-change-events?productId=${product.id}` });
    assert.equal(listed.find((e) => e._id === changeRow.entityId).accepted, true);
  });

  test('the drain went through the account\'s Web Lock, and released it (the fail-closed path is the one under test)', async () => {
    const owner = authManager.getOwnerId();
    assert.ok(owner, 'the real token carries an owner id');
    await productService.createProduct({ name: 'Locked sync' });
    const result = await syncDrainer.drain();
    assert.equal(result.stopped, false);
    assert.ok(result.processed > 0);
    assert.deepEqual([...new Set(fakeLocks.granted)], [drainLockName(owner)]);
    assert.equal(fakeLocks.held.size, 0);
  });

  test('idempotent redelivery: re-queueing an already-synced StockEvent does not apply it twice', async () => {
    const { product } = await productService.createProduct({ name: 'Milk' });
    const { event } = await stockService.addStock({ productId: product.id, quantity: 5 });
    await drain();
    assert.equal((await Product.findById(product.id).lean()).quantity, 5);

    // Simulate a lost response: the same event row is delivered again.
    const original = await db.syncQueue.filter((r) => r.entityId === event.id).first();
    assert.equal(original, undefined); // it was deleted on success...
    await db.syncQueue.add({
      entityType: 'stockEvent', operation: 'insert', entityId: event.id, clientId: event.id,
      payload: { ...event, appliedQuantity: 5, expectedCurrentQuantity: 0 },
      attempts: 0, status: 'pending', createdAt: new Date().toISOString(), lastError: null,
    });
    const { result } = await drain();

    assert.equal(result.failed, 0); // idempotent no-op, not a 409
    assert.equal(await StockEvent.countDocuments({}), 1);
    assert.equal((await Product.findById(product.id).lean()).quantity, 5);
  });

  test('a permanent rejection (reversal whose original never synced) is marked failed, is not retried, and the drain continues', async () => {
    const { product } = await productService.createProduct({ name: 'Milk' });
    await stockService.addStock({ productId: product.id, quantity: 5 });
    const { event: removed } = await stockService.removeStock({ productId: product.id, quantity: 2 });
    await stockService.reverseEvent(removed.id);
    // Lose the original from the queue only (simulates it having been rejected earlier).
    await db.syncQueue.filter((r) => r.entityId === removed.id).delete();

    const { result } = await drain();

    assert.equal(result.stopped, false);
    assert.ok(result.failed >= 1);
    const failed = await db.syncQueue.where('status').equals('failed').toArray();
    // The server has only the ADD applied, so the reversed event is missing there:
    // NOT_FOUND, which is permanent under the existing classifier.
    assert.ok(
      failed.some((r) => /NOT_FOUND/.test(r.lastError)),
      `unexpected lastError values: ${JSON.stringify(failed.map((r) => r.lastError))}`
    );
    const before = await db.syncQueue.count();
    await drain(); // failed rows are not automatically retried
    assert.equal(await db.syncQueue.count(), before);
  });

  test('a real transient failure (server down) stops the drain and leaves the entry recoverable; a later drain succeeds', async () => {
    await classifications.create('tag', { id: 'tag-x', name: 'x', archived: false, isDefault: false });
    const realFetch = global.fetch;
    global.fetch = async () => { throw new TypeError('fetch failed'); };
    try {
      const { result } = await drain();
      assert.equal(result.stopped, true);
    } finally {
      global.fetch = realFetch;
    }
    assert.equal((await db.syncQueue.toArray())[0].status, 'processing');
    const { result } = await drain(); // recovery -> pending -> delivered
    assert.equal(result.processed, 1);
    assert.equal(await db.syncQueue.count(), 0);
  });

  // #33A: a product created together with its opening stock is one local transaction
  // that queues the product's create and then the stock event. Through the real drainer
  // and backend, both arrive in that order and the server's quantity is the event's.
  test('a product created with opening stock syncs in one drain, and later stock on top of it stays consistent', async () => {
    const { product, event, errors } = await stockService.createProductWithOpeningStock({
      fields: { name: 'Parle-G', notes: 'Best seller', sellingPrice: 10 },
      openingStock: { quantity: 24, costPerUnit: 8.5, purchaseDate: '2026-12-04' }
    });
    assert.deepEqual(errors, []);
    const queued = await db.syncQueue.orderBy('localId').toArray();
    assert.deepEqual(queued.map((e) => e.entityType), ['product', 'stockEvent']);

    const first = await drain();
    assert.equal(first.result.failed, 0);
    assert.equal(await db.syncQueue.count(), 0);

    const remote = await Product.findById(product.id).lean();
    assert.equal(remote.name, 'Parle-G');
    assert.equal(remote.notes, 'Best seller');
    assert.equal(remote.sellingPrice, 10);
    assert.equal(remote.quantity, 24);
    const remoteEvent = await StockEvent.findById(event.id).lean();
    assert.equal(remoteEvent.type, 'ADD');
    assert.equal(remoteEvent.costPerUnit, 8.5);
    assert.equal(remoteEvent.purchaseDate, '2026-12-04');
    assert.equal(remoteEvent.appliedQuantity, 24);

    await stockService.addStock({ productId: product.id, quantity: 6 });
    const second = await drain();
    assert.equal(second.result.failed, 0);
    assert.equal((await Product.findById(product.id).lean()).quantity, 30);
  });

  // The opening-stock path builds its create entry with the same marked builder, so a
  // rejected create holds the opening stock event too instead of failing it.
  test('a rejected create of a product with opening stock holds the stock event, and delivers both once the create is retried', async () => {
    const { product } = await stockService.createProductWithOpeningStock({
      fields: { name: 'Parle-G' },
      openingStock: { quantity: 24 }
    });
    const create = (await db.syncQueue.toArray()).find((e) => e.entityType === 'product');
    const goodPayload = create.payload;
    await db.syncQueue.update(create.localId, { payload: { ...goodPayload, name: 123 } }); // the server will reject this

    const first = await drain();
    assert.equal(first.result.failed, 1);
    const rows = await db.syncQueue.orderBy('localId').toArray();
    assert.deepEqual(rows.map((r) => [r.entityType, r.status]), [['product', 'failed'], ['stockEvent', 'pending']]);
    assert.equal(await Product.countDocuments({}), 0);
    assert.equal(await StockEvent.countDocuments({}), 0);
    assert.equal((await db.products.get(product.id)).quantity, 24); // local data intact

    await db.syncQueue.update(create.localId, { payload: goodPayload, status: 'pending', attempts: 0, lastError: null });
    const second = await drain();
    assert.equal(second.result.failed, 0);
    assert.equal(await db.syncQueue.count(), 0);
    assert.equal((await Product.findById(product.id).lean()).quantity, 24);
    assert.equal(await StockEvent.countDocuments({}), 1);
  });

  // A product whose create the server rejected permanently is not on the server. Its
  // later entries (stock, edits) must not be sent to be rejected as "not found" and
  // permanently failed too: they are held back, intact and in order, and go through
  // once the create does. (There is no retry button yet, #47; the test does what a
  // retry will: puts the failed entry back to pending, after the cause is fixed.)
  test('a rejected product create holds its later entries, loses nothing, and everything delivers in order once the create is retried', async () => {
    const { product } = await productService.createProduct({ name: 'Parle-G' });
    const create = (await db.syncQueue.toArray()).find((e) => e.entityType === 'product');
    const goodPayload = create.payload;
    await db.syncQueue.update(create.localId, { payload: { ...goodPayload, name: 123 } }); // the server will reject this

    await stockService.addStock({ productId: product.id, quantity: 4 });
    await productService.updateProduct(await db.products.get(product.id), { notes: 'edited later' });

    const first = await drain();
    assert.equal(first.result.failed, 1); // only the create itself
    const rows = await db.syncQueue.orderBy('localId').toArray();
    assert.deepEqual(rows.map((r) => [r.entityType, r.status]).slice(0, 1), [['product', 'failed']]);
    assert.ok(rows.slice(1).every((r) => r.status === 'pending'), 'every later entry is still pending, none failed');
    assert.equal(await Product.countDocuments({}), 0);
    assert.equal(await StockEvent.countDocuments({}), 0);
    assert.equal((await db.products.get(product.id)).quantity, 4); // local data intact

    // The cause is fixed and the failed create is retried.
    await db.syncQueue.update(create.localId, { payload: goodPayload, status: 'pending', attempts: 0, lastError: null });
    const second = await drain();
    assert.equal(second.result.failed, 0);
    assert.equal(await db.syncQueue.count(), 0);

    const remote = await Product.findById(product.id).lean();
    assert.equal(remote.name, 'Parle-G');
    assert.equal(remote.notes, 'edited later');
    assert.equal(remote.quantity, 4);
    assert.equal(await StockEvent.countDocuments({}), 1);
  });

  // Phase 6G locked rule: on an existing Product a tracked field has no
  // client authority without its fieldMutations entry. #33A: the client no longer
  // SENDS a stale snapshot (see the next test), but the backend must still protect
  // the newer LWW value if one arrives, from an older client, a replayed entry or a
  // bug. So this builds the old full-snapshot entry by hand and queues it.
  test('defense in depth: a stale FULL snapshot (as older clients sent) must not revert a newer LWW-protected sellingPrice', async () => {
    const { product } = await productService.createProduct({ name: 'Milk' });
    await drain();
    await Product.updateOne({ _id: product.id }, { $set: {
      sellingPrice: 65,
      'fieldTimestamps.sellingPrice': { timestamp: new Date('2099-01-01T00:00:00.000Z'), eventId: 'evt-newer' },
    } });
    // The old shape: the whole stale product (sellingPrice null) and no fieldMutations for it.
    await db.syncQueue.add({
      entityType: 'product', operation: 'upsert', entityId: product.id, clientId: generateId(),
      payload: { ...product, quantity: 3, fieldMutations: {} },
      attempts: 0, status: 'pending', createdAt: new Date().toISOString(), lastError: null,
    });
    const entry = (await db.syncQueue.where('entityType').equals('product').toArray()).pop();
    assert.equal(Object.hasOwn(entry.payload, 'sellingPrice'), true);
    assert.equal(entry.payload.sellingPrice ?? null, null);

    const { result } = await drain();
    assert.equal(result.failed, 0); // the backend ACCEPTS the upsert...

    const remote = await Product.findById(product.id).lean();
    assert.equal(remote.sellingPrice, 65); // ...but the newer server value is preserved
    assert.equal(remote.fieldTimestamps.sellingPrice.eventId, 'evt-newer');
  });

  // #33A: what a stock commit actually queues for the product is { id, quantity }, so
  // a stale copy of its other fields never travels at all.
  test('a stale device\'s stock commit queues no product fields beyond id and quantity, and leaves a newer sellingPrice alone', async () => {
    const { product } = await productService.createProduct({ name: 'Milk' });
    await drain();
    await Product.updateOne({ _id: product.id }, { $set: {
      sellingPrice: 65,
      'fieldTimestamps.sellingPrice': { timestamp: new Date('2099-01-01T00:00:00.000Z'), eventId: 'evt-newer' },
    } });
    await stockService.addStock({ productId: product.id, quantity: 3 });
    const productEntry = (await db.syncQueue.where('entityType').equals('product').toArray()).pop();
    assert.deepEqual(productEntry.payload, { id: product.id, quantity: 3 });

    const { result } = await drain();
    assert.equal(result.failed, 0);

    const remote = await Product.findById(product.id).lean();
    assert.equal(remote.sellingPrice, 65);
    assert.equal(remote.fieldTimestamps.sellingPrice.eventId, 'evt-newer');
    assert.equal(remote.quantity, 3);
  });
});
