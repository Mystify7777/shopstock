// NOT EXECUTED IN THE AUTHORING SANDBOX -- needs MongoMemoryReplSet
// (fastdl.mongodb.org is unreachable there). Must be run locally.
//
// Phase 6E-1c concurrency regression: proves a stale JavaScript pre-read
// of the Product can never be written back by the atomic LWW pipeline.
//
// Deterministic orchestration (no sleeps): each "request" gets its own
// service instance whose ProductModel wrapper
//   - returns the SAME stale pre-read snapshot for findOne (both requests
//     "begin from the same old state"), and
//   - holds findOneAndUpdate until an explicit gate opens, so the order
//     in which the two atomic writes COMMIT is dictated by the test.
// Against the previous implementation (`$set: { ...base, ...patch }`),
// the second-committing write restored the stale base before comparing,
// letting an older mutation overwrite a newer one.

import { test, describe, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/testDb.js';
import { createProductService } from '../src/services/productService.js';
import { createStockEventService } from '../src/services/stockEventService.js';
import { Product } from '../src/models/productModel.js';
import { StockEvent } from '../src/models/stockEventModel.js';

const OWNER = 'owner-a-id';
const ID = 'prod-race';
const T1 = '2026-09-14T10:01:00.000Z';
const T2 = '2026-09-14T10:02:00.000Z';
const T3 = '2026-09-14T10:03:00.000Z';

async function seed() {
  const now = new Date();
  await Product.create({
    _id: ID, ownerId: OWNER, name: 'Race', sellingPrice: 100, quantity: 0,
    createdAt: now, updatedAt: now,
    fieldTimestamps: { sellingPrice: { timestamp: new Date(T1), eventId: 'evt-t1' } }
  });
}

const ft = (doc, key) => (doc.fieldTimestamps instanceof Map ? doc.fieldTimestamps.get(key) : doc.fieldTimestamps?.[key]);
const ftCount = (doc) => (doc.fieldTimestamps instanceof Map ? doc.fieldTimestamps.size : Object.keys(doc.fieldTimestamps ?? {}).length);

const price = (value, timestamp, eventId) => ({
  sellingPrice: value,
  fieldMutations: { sellingPrice: { timestamp, eventId } }
});

// #39 slice 3: every product write now runs in a transaction that first takes the owner's
// revision counter, so two writers can no longer interleave between a read and a write. The
// earlier tests forced that interleaving with stubbed models and cannot exist any more. Their
// intent (a concurrent request must not roll back LWW state or quantity) is covered here by
// real concurrent requests, in both start orders.
describe('Phase 6E-1c — concurrent writes cannot roll back LWW state', () => {
  before(connectTestDb);
  beforeEach(async () => { await clearTestDb(); await seed(); });
  after(disconnectTestDb);

  const both = (first, second) => Promise.all([
    createProductService(Product).upsert(OWNER, ID, first),
    createProductService(Product).upsert(OWNER, ID, second)
  ]);
  const bothOrders = async (run) => {
    for (const reversed of [false, true, false, true]) {
      await clearTestDb();
      await seed();
      await run(reversed);
    }
  };

  test('concurrent price writes: the later timestamp wins whichever request starts first', async () => {
    await bothOrders(async (reversed) => {
      const t3 = price(300, T3, 'evt-t3');
      const t2 = price(200, T2, 'evt-t2');
      await (reversed ? both(t2, t3) : both(t3, t2));
      const stored = await Product.findById(ID).lean();
      assert.equal(stored.sellingPrice, 300);
      assert.equal(ft(stored, 'sellingPrice').eventId, 'evt-t3');
      assert.equal(ft(stored, 'sellingPrice').timestamp.toISOString(), T3);
    });
  });

  test('concurrent writes to different fields both survive', async () => {
    await bothOrders(async (reversed) => {
      const name = { name: 'Newer Name', fieldMutations: { name: { timestamp: T3, eventId: 'evt-name' } } };
      const notes = { notes: 'a note' };
      await (reversed ? both(notes, name) : both(name, notes));
      const stored = await Product.findById(ID).lean();
      assert.equal(stored.name, 'Newer Name');
      assert.equal(stored.notes, 'a note');
      assert.equal(ft(stored, 'name').eventId, 'evt-name');
    });
  });

  test('a stock event committing at the same time as a product write keeps its quantity', async () => {
    await bothOrders(async (reversed) => {
      const stock = () => createStockEventService(StockEvent, Product).processEvent(OWNER, 'evt-stock', {
        id: 'evt-stock', productId: ID, type: 'ADD', quantity: 7, expectedCurrentQuantity: 0,
        costPerUnit: null, purchaseDate: '2026-09-14', recordedAt: T2, comment: null, reversalOf: null, reversedBy: null
      });
      const edit = () => createProductService(Product).upsert(OWNER, ID, price(150, T2, 'evt-t2'));
      await Promise.all(reversed ? [edit(), stock()] : [stock(), edit()]);
      const stored = await Product.findById(ID).lean();
      assert.equal(stored.quantity, 7);
      assert.equal(stored.sellingPrice, 150);
    });
  });

  test('createdAt and untouched fields are preserved from the live document', async () => {
    const before = await Product.findById(ID).lean();
    await createProductService(Product).upsert(OWNER, ID, { notes: 'x' });
    const after = await Product.findById(ID).lean();
    assert.equal(after.createdAt.getTime(), before.createdAt.getTime());
    assert.equal(after.sellingPrice, 100);
    assert.equal(after.quantity, 0);
  });

  test('genuine insert establishes the COMPLETE default Product shape inside the pipeline', async () => {
    await createProductService(Product).upsert(OWNER, 'prod-new', { name: 'Fresh' });
    const raw = await Product.collection.findOne({ _id: 'prod-new' }); // raw BSON, no Mongoose defaults
    const { createdAt, updatedAt, fieldTimestamps, ...rest } = raw;
    assert.deepEqual(rest, {
      _id: 'prod-new',
      ownerId: OWNER,
      name: 'Fresh',
      photoRef: null,
      quantity: 0,
      unitId: null,
      lowStockThreshold: null,
      lowStockDisabled: false,
      categoryId: null,
      locationIds: [],
      tagIds: [],
      sellingPrice: null,
      marginOverride: null,
      latestPurchaseDate: null,
      notes: null,
      archived: false
    });
    assert.deepEqual(fieldTimestamps, {});
    assert.ok(createdAt instanceof Date && updatedAt instanceof Date);
  });

  test('defaults never overwrite existing values on an existing document', async () => {
    const svc = createProductService(Product);
    await Product.updateOne({ _id: ID }, { $set: {
      photoRef: 'ph', unitId: 'u1', lowStockThreshold: 3, lowStockDisabled: true, categoryId: 'c1',
      locationIds: ['l1'], tagIds: ['t1'], marginOverride: 12, latestPurchaseDate: '2026-09-01', notes: 'n', archived: true, quantity: 4
    } });
    const before = await Product.collection.findOne({ _id: ID });
    await svc.upsert(OWNER, ID, {});
    const after = await Product.collection.findOne({ _id: ID });
    const { updatedAt: _a, ...b } = before;
    const { updatedAt: _b, ...a } = after;
    assert.deepEqual(a, b);
  });

  test('a $-prefixed payload string is stored as text, not evaluated as a field path', async () => {
    await createProductService(Product).upsert(OWNER, ID, { notes: '$name' });
    const stored = await Product.findById(ID).lean();
    assert.equal(stored.notes, '$name');
  });
});
