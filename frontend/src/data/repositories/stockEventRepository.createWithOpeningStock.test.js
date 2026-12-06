import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createDatabase } from '../db/schema.js';
import {
  createStockEventRepository,
  InvalidProductError,
  InvalidStockEventError,
  ProductAlreadyExistsError
} from './stockEventRepository.js';
import { createProduct } from '../../domain/product/productFactory.js';
import { createAddStockEvent, createRemoveStockEvent } from '../../domain/stock/stockEventFactory.js';
import { applyStockEvent } from '../../domain/stock/applyStockEvent.js';
import { createSyncRequest } from '../sync/syncRequest.js';

// Creating a product together with its opening stock (#33A): one transaction, product
// entry queued before the stock event's. Real Dexie over fake-indexeddb; the only thing
// faked is a deliberate write failure.

let db;
let repo;
beforeEach(() => {
  db = createDatabase();
  repo = createStockEventRepository(db);
});
afterEach(async () => {
  if (db.isOpen()) db.close();
  await db.delete();
});

function params(overrides = {}) {
  const { product } = createProduct({ name: 'Parle-G', notes: 'Best seller', categoryId: 'cat-1' });
  const { event } = createAddStockEvent({ productId: product.id, quantity: 24, costPerUnit: 8.5, purchaseDate: '2026-12-04' });
  const { nextQuantity, appliedQuantity } = applyStockEvent(0, event);
  return { product, event, appliedQuantity, nextQuantity, ...overrides };
}
const counts = async () => ({
  products: await db.products.count(),
  stockEvents: await db.stockEvents.count(),
  queue: await db.syncQueue.count()
});
const NOTHING = { products: 0, stockEvents: 0, queue: 0 };

describe('a successful create with opening stock', () => {
  it('stores the product with the opening quantity, and the event with its appliedQuantity', async () => {
    const p = params();
    const result = await repo.createWithOpeningStock(p);

    const product = await db.products.get(p.product.id);
    expect(product).toEqual({ ...p.product, quantity: 24 });
    expect(result.product).toEqual(product);
    const event = await db.stockEvents.get(p.event.id);
    expect(event).toEqual({ ...p.event, appliedQuantity: 24 });
    expect(result.event).toEqual(event);
    expect(event).toMatchObject({ type: 'ADD', costPerUnit: 8.5, purchaseDate: '2026-12-04', comment: null });
  });

  it('queues exactly two entries, the product create FIRST and the stock event second', async () => {
    const p = params();
    await repo.createWithOpeningStock(p);
    const queue = await db.syncQueue.orderBy('localId').toArray();

    expect(queue.map((e) => [e.entityType, e.entityId])).toEqual([
      ['product', p.product.id],
      ['stockEvent', p.event.id]
    ]);
    expect(queue.every((e) => e.status === 'pending' && e.attempts === 0 && e.lastError === null)).toBe(true);
  });

  it('the product entry is a marked create with the whole product; the event entry carries appliedQuantity and expectedCurrentQuantity 0', async () => {
    const p = params();
    await repo.createWithOpeningStock(p);
    const [productEntry, eventEntry] = await db.syncQueue.orderBy('localId').toArray();

    expect(productEntry.isCreate).toBe(true);
    expect(productEntry.operation).toBe('upsert');
    expect(productEntry.payload).toMatchObject({ id: p.product.id, name: 'Parle-G', notes: 'Best seller', categoryId: 'cat-1', fieldMutations: {} });
    expect(Object.hasOwn(eventEntry, 'isCreate')).toBe(false);
    expect(eventEntry.operation).toBe('insert');
    expect(eventEntry.payload).toMatchObject({ id: p.event.id, productId: p.product.id, type: 'ADD', quantity: 24, appliedQuantity: 24, expectedCurrentQuantity: 0 });
  });

  it('what goes on the wire: the product body has no quantity (the server derives it from the event)', async () => {
    await repo.createWithOpeningStock(params());
    const [productEntry, eventEntry] = await db.syncQueue.orderBy('localId').toArray();
    const productRequest = createSyncRequest(productEntry);
    expect(Object.hasOwn(productRequest.body, 'quantity')).toBe(false);
    expect(productRequest.body.name).toBe('Parle-G');
    expect(createSyncRequest(eventEntry).body.quantity).toBe(24);
  });

  it('supports decimal quantities', async () => {
    const { product } = createProduct({ name: 'Rice' });
    const { event } = createAddStockEvent({ productId: product.id, quantity: 2.5 });
    const { nextQuantity, appliedQuantity } = applyStockEvent(0, event);
    await repo.createWithOpeningStock({ product, event, appliedQuantity, nextQuantity });
    expect((await db.products.get(product.id)).quantity).toBe(2.5);
  });
});

describe('atomicity: a failure at any write leaves nothing behind', () => {
  // Make the nth call of table[method] throw, then attempt the create.
  async function failAt(table, method, nth) {
    let calls = 0;
    const original = table[method].bind(table);
    table[method] = async (...args) => {
      calls += 1;
      if (calls === nth) throw new Error(`forced failure at ${method} #${nth}`);
      return original(...args);
    };
    try {
      await expect(repo.createWithOpeningStock(params())).rejects.toThrow('forced failure');
    } finally {
      table[method] = original;
    }
  }

  const boundaries = [
    ['the product write', () => db.products, 'add', 1],
    ['the product\'s queue entry', () => db.syncQueue, 'add', 1],
    ['the stock event write', () => db.stockEvents, 'add', 1],
    ['the stock event\'s queue entry', () => db.syncQueue, 'add', 2]
  ];

  for (const [label, table, method, nth] of boundaries) {
    it(`rolls back all four writes when ${label} fails, and a later attempt succeeds`, async () => {
      await failAt(table(), method, nth);
      expect(await counts()).toEqual(NOTHING);
      await repo.createWithOpeningStock(params());
      expect(await counts()).toEqual({ products: 1, stockEvents: 1, queue: 2 });
    });
  }
});

describe('what it refuses (and writes nothing for)', () => {
  it('a product that already exists: ProductAlreadyExistsError, the stored product and queue untouched', async () => {
    const p = params();
    await db.products.add({ ...p.product, name: 'Already here', quantity: 7 });
    await expect(repo.createWithOpeningStock(p)).rejects.toThrow(ProductAlreadyExistsError);
    expect((await db.products.get(p.product.id)).name).toBe('Already here');
    expect(await db.stockEvents.count()).toBe(0);
    expect(await db.syncQueue.count()).toBe(0);
  });

  const bad = [
    ['no product', (p) => ({ ...p, product: null }), InvalidProductError],
    ['a product without an id', (p) => ({ ...p, product: { ...p.product, id: '' } }), InvalidProductError],
    ['a product that already has stock', (p) => ({ ...p, product: { ...p.product, quantity: 5 } }), InvalidProductError],
    ['no event', (p) => ({ ...p, event: null }), InvalidStockEventError],
    ['an event for a different product', (p) => ({ ...p, event: { ...p.event, productId: 'someone-else' } }), InvalidStockEventError],
    ['a REMOVE event', (p) => ({ ...p, event: createRemoveStockEvent({ productId: p.product.id, quantity: 2 }).event }), InvalidStockEventError],
    ['an applied quantity of 0', (p) => ({ ...p, appliedQuantity: 0, nextQuantity: 0 }), InvalidStockEventError],
    ['a next quantity that is not the applied quantity', (p) => ({ ...p, nextQuantity: 99 }), InvalidStockEventError],
    // The event adds 24 in all of these.
    ['applied and next quantity that AGREE with each other but not with the event (5 and 5)', (p) => ({ ...p, appliedQuantity: 5, nextQuantity: 5 }), InvalidStockEventError],
    ['applied and next quantity both larger than the event (30 and 30)', (p) => ({ ...p, appliedQuantity: 30, nextQuantity: 30 }), InvalidStockEventError],
    ['the right applied quantity but a wrong next quantity (24 and 5)', (p) => ({ ...p, appliedQuantity: 24, nextQuantity: 5 }), InvalidStockEventError],
    ['a wrong applied quantity but the right next quantity (5 and 24)', (p) => ({ ...p, appliedQuantity: 5, nextQuantity: 24 }), InvalidStockEventError],
    ['quantities that are numeric strings ("24" and "24")', (p) => ({ ...p, appliedQuantity: '24', nextQuantity: '24' }), InvalidStockEventError],
    ['quantities that are missing', (p) => ({ ...p, appliedQuantity: undefined, nextQuantity: undefined }), InvalidStockEventError],
    ['quantities that are NaN', (p) => ({ ...p, appliedQuantity: NaN, nextQuantity: NaN }), InvalidStockEventError],
    ['an event whose own quantity is not a positive number (applyStockEvent cannot apply it)', (p) => ({ ...p, event: { ...p.event, quantity: -4 }, appliedQuantity: 24, nextQuantity: 24 }), InvalidStockEventError]
  ];
  for (const [label, mutate, ErrorType] of bad) {
    it(`${label}: throws ${ErrorType.name} and writes nothing`, async () => {
      await expect(repo.createWithOpeningStock(mutate(params()))).rejects.toThrow(ErrorType);
      expect(await counts()).toEqual(NOTHING);
    });
  }
});

describe('a rejected create leaves every table exactly as it was', () => {
  it('with other data already stored, products, stock events and the queue are unchanged by each inconsistent request', async () => {
    // Existing data in all three tables: another product, its history and its queue entry.
    const other = params();
    await repo.createWithOpeningStock(other);
    const snapshot = async () => ({
      products: await db.products.toArray(),
      stockEvents: await db.stockEvents.toArray(),
      queue: await db.syncQueue.toArray()
    });
    const before = await snapshot();

    const attempts = [
      { appliedQuantity: 5, nextQuantity: 5 },
      { appliedQuantity: 24, nextQuantity: 5 },
      { appliedQuantity: 5, nextQuantity: 24 },
      { appliedQuantity: 30, nextQuantity: 30 }
    ];
    for (const wrong of attempts) {
      // eslint-disable-next-line no-await-in-loop
      await expect(repo.createWithOpeningStock({ ...params(), ...wrong })).rejects.toThrow(InvalidStockEventError);
      // eslint-disable-next-line no-await-in-loop
      expect(await snapshot()).toEqual(before);
    }
  });

  it('the error says what the event requires', async () => {
    await expect(repo.createWithOpeningStock({ ...params(), appliedQuantity: 5, nextQuantity: 5 })).rejects.toThrow(
      /adds 24.*must be 24 and 24, not 5 and 5/
    );
  });
});
