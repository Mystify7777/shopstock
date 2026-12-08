import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createDatabase } from '../db/schema.js';
import { createProductRepository, ProductNotFoundError, InvalidChangeEventsError } from './productRepository.js';
import { createProduct } from '../../domain/product/productFactory.js';
import { generateId } from '../../domain/shared/ids.js';

// updateLatest (#33A review): read the latest row, compute the new version from it, and
// write it, all in ONE transaction. Real Dexie over fake-indexeddb.

let db;
let repo;
beforeEach(() => {
  db = createDatabase();
  repo = createProductRepository(db);
});
afterEach(async () => {
  if (db.isOpen()) db.close();
  await db.delete();
});

async function seed(overrides = {}) {
  const { product } = createProduct({ name: 'Parle-G', notes: 'n', unitId: 'unit-1', sellingPrice: 10, ...overrides });
  await repo.create(product);
  await db.syncQueue.clear();
  return product;
}
const changeEvent = (productId, field, oldValue, newValue) => ({
  id: generateId(), productId, field, oldValue, newValue, timestamp: new Date().toISOString(), accepted: true
});
const counts = async () => ({ events: await db.productChangeEvents.count(), queue: await db.syncQueue.count() });

describe('updateLatest: what it writes', () => {
  it('computes from the stored row, stores the result, queues a sparse product entry and the change entries', async () => {
    const product = await seed();
    let seen;
    const result = await repo.updateLatest(product.id, (current) => {
      seen = current;
      return {
        product: { ...current, sellingPrice: 12, updatedAt: '2030-01-01T00:00:00.000Z' },
        changeEvents: [changeEvent(product.id, 'sellingPrice', 10, 12)]
      };
    });

    expect(seen).toEqual(product);
    expect(result.written).toBe(true);
    expect(result.product.sellingPrice).toBe(12);
    expect((await db.products.get(product.id)).sellingPrice).toBe(12);
    const queue = await db.syncQueue.orderBy('localId').toArray();
    expect(queue.map((e) => e.entityType)).toEqual(['productChangeEvent', 'product']);
    expect(Object.keys(queue[1].payload).sort()).toEqual(['fieldMutations', 'id', 'sellingPrice', 'updatedAt']);
  });

  it('null from compute writes and queues nothing, and returns the current product', async () => {
    const product = await seed();
    const result = await repo.updateLatest(product.id, () => null);
    expect(result).toEqual({ written: false, product });
    expect(await counts()).toEqual({ events: 0, queue: 0 });
  });

  it('a product that does not exist: ProductNotFoundError, compute is never called', async () => {
    let called = false;
    await expect(repo.updateLatest('ghost', () => { called = true; return null; })).rejects.toThrow(ProductNotFoundError);
    expect(called).toBe(false);
  });

  it('keeps the quantity stored right now, whatever compute returns', async () => {
    const product = await seed();
    await db.products.update(product.id, { quantity: 9 });
    const { product: stored } = await repo.updateLatest(product.id, (current) => ({ product: { ...current, quantity: 1234, notes: 'x' } }));
    expect(stored.quantity).toBe(9);
    expect((await db.products.get(product.id)).quantity).toBe(9);
  });
});

describe('updateLatest: what it refuses, writing nothing', () => {
  it('requires a function', async () => {
    const product = await seed();
    await expect(repo.updateLatest(product.id)).rejects.toThrow(TypeError);
  });

  it('an async compute is refused: it would end the transaction before the write', async () => {
    const product = await seed();
    await expect(repo.updateLatest(product.id, async (current) => ({ product: { ...current, notes: 'x' } }))).rejects.toThrow(/synchronous/);
    expect((await db.products.get(product.id)).notes).toBe('n');
    expect(await counts()).toEqual({ events: 0, queue: 0 });
  });

  it('a product with another id, or no product, is refused', async () => {
    const product = await seed();
    await expect(repo.updateLatest(product.id, (c) => ({ product: { ...c, id: 'someone-else' } }))).rejects.toThrow(InvalidChangeEventsError);
    await expect(repo.updateLatest(product.id, () => ({}))).rejects.toThrow(InvalidChangeEventsError);
    expect(await counts()).toEqual({ events: 0, queue: 0 });
  });

  it('change events that are not an array, or are for another product, are refused', async () => {
    const product = await seed();
    await expect(repo.updateLatest(product.id, (c) => ({ product: c, changeEvents: 'no' }))).rejects.toThrow(InvalidChangeEventsError);
    await expect(repo.updateLatest(product.id, (c) => ({ product: c, changeEvents: [changeEvent('other', 'name', 'a', 'b')] }))).rejects.toThrow(InvalidChangeEventsError);
    await expect(repo.updateLatest(product.id, (c) => ({ product: c, changeEvents: [null] }))).rejects.toThrow(InvalidChangeEventsError);
    expect(await counts()).toEqual({ events: 0, queue: 0 });
  });

  it('an error thrown by compute aborts everything', async () => {
    const product = await seed();
    await expect(repo.updateLatest(product.id, () => { throw new Error('rule broken'); })).rejects.toThrow('rule broken');
    expect(await counts()).toEqual({ events: 0, queue: 0 });
  });
});

describe('updateLatest: atomicity, a failure at any write leaves nothing behind', () => {
  async function failAt(table, method, nth, product) {
    let calls = 0;
    const original = table[method].bind(table);
    table[method] = async (...args) => {
      calls += 1;
      if (calls === nth) throw new Error(`forced failure at ${method} #${nth}`);
      return original(...args);
    };
    try {
      await expect(
        repo.updateLatest(product.id, (c) => ({
          product: { ...c, name: 'Renamed', sellingPrice: 12 },
          changeEvents: [changeEvent(product.id, 'name', 'Parle-G', 'Renamed'), changeEvent(product.id, 'sellingPrice', 10, 12)]
        }))
      ).rejects.toThrow('forced failure');
    } finally {
      table[method] = original;
    }
  }

  const boundaries = [
    ['the product write', () => db.products, 'put', 1],
    ['the first change event', () => db.productChangeEvents, 'add', 1],
    ['the second change event', () => db.productChangeEvents, 'add', 2],
    ['the first change event\'s queue entry', () => db.syncQueue, 'add', 1],
    ['the second change event\'s queue entry', () => db.syncQueue, 'add', 2],
    ['the product\'s queue entry', () => db.syncQueue, 'add', 3]
  ];
  for (const [label, table, method, nth] of boundaries) {
    it(`rolls everything back when ${label} fails`, async () => {
      const product = await seed();
      await failAt(table(), method, nth, product);
      expect(await db.products.get(product.id)).toEqual(product);
      expect(await counts()).toEqual({ events: 0, queue: 0 });
    });
  }
});

describe('update() still behaves as it did', () => {
  it('stores and queues through the shared write path', async () => {
    const product = await seed();
    const next = { ...product, notes: 'changed', updatedAt: '2030-01-01T00:00:00.000Z' };
    expect(await repo.update(next, [])).toBe(next);
    const [entry] = await db.syncQueue.toArray();
    expect(entry.payload).toEqual({ id: product.id, notes: 'changed', updatedAt: '2030-01-01T00:00:00.000Z', fieldMutations: {} });
  });
});
