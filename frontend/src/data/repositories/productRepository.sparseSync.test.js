import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createDatabase } from '../db/schema.js';
import { createProductRepository, ProductNotFoundError } from './productRepository.js';
import { createStockEventRepository } from './stockEventRepository.js';
import { createProduct } from '../../domain/product/productFactory.js';
import { createAddStockEvent } from '../../domain/stock/stockEventFactory.js';
import { applyStockEvent } from '../../domain/stock/applyStockEvent.js';
import { generateId } from '../../domain/shared/ids.js';
import { createSyncRequest } from '../sync/syncRequest.js';

// #33A: what is QUEUED FOR THE SERVER when a product changes. Only the fields this
// mutation changed are sent (plus id and fieldMutations); the local row stays the
// whole product. Why: the backend applies a field that is present and leaves an
// absent one alone, so a stale device sending a full snapshot would overwrite
// another device's change to a field with no per-field timestamp.

const FIELDS = {
  name: 'Parle-G',
  notes: 'Best seller',
  categoryId: 'cat-1',
  unitId: 'unit-1',
  locationIds: ['loc-1', 'loc-2'],
  tagIds: ['tag-1'],
  sellingPrice: 10,
  lowStockThreshold: 3,
  lowStockDisabled: false,
  marginOverride: 20
};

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
  const { product } = createProduct({ ...FIELDS, ...overrides });
  await repo.create(product);
  await db.syncQueue.clear();
  return product;
}
const changeEvent = (productId, field, newValue, oldValue) => ({
  id: generateId(), productId, field, oldValue, newValue, timestamp: new Date().toISOString(), accepted: true
});
const queuedProductEntries = async () => (await db.syncQueue.toArray()).filter((e) => e.entityType === 'product');
const later = (product, changes) => ({ ...product, ...changes, updatedAt: '2030-01-01T00:00:00.000Z' });

describe('update(): the queued product payload carries only what changed', () => {
  it('changing notes queues id, notes, updatedAt and an empty fieldMutations, and nothing else', async () => {
    const product = await seed();
    const next = later(product, { notes: 'Changed' });
    await repo.update(next, []);
    const [entry] = await queuedProductEntries();
    expect(entry.payload).toEqual({ id: product.id, notes: 'Changed', updatedAt: '2030-01-01T00:00:00.000Z', fieldMutations: {} });
  });

  it('the local row is still the whole product', async () => {
    const product = await seed();
    await repo.update(later(product, { notes: 'Changed' }), []);
    expect(await db.products.get(product.id)).toEqual(later(product, { notes: 'Changed' }));
  });

  it('a tracked field is sent with its fieldMutations entry; an untracked one rides along; nothing else does', async () => {
    const product = await seed();
    const event = changeEvent(product.id, 'sellingPrice', 12, 10);
    await repo.update(later(product, { sellingPrice: 12, unitId: 'unit-2' }), [event]);
    const [entry] = await queuedProductEntries();
    expect(entry.payload).toEqual({
      id: product.id,
      sellingPrice: 12,
      unitId: 'unit-2',
      updatedAt: '2030-01-01T00:00:00.000Z',
      fieldMutations: { sellingPrice: { timestamp: event.timestamp, eventId: event.id } }
    });
    expect(Object.hasOwn(entry.payload, 'notes')).toBe(false);
    expect(Object.hasOwn(entry.payload, 'name')).toBe(false);
  });

  it('every untracked field is sent when it changes, and only then', async () => {
    const product = await seed();
    const changes = { unitId: 'u9', lowStockThreshold: 8, lowStockDisabled: true, marginOverride: 35, notes: 'n', photoRef: 'photo-1', latestPurchaseDate: '2026-12-01' };
    await repo.update(later(product, changes), []);
    const [entry] = await queuedProductEntries();
    expect(entry.payload).toEqual({ id: product.id, ...changes, updatedAt: '2030-01-01T00:00:00.000Z', fieldMutations: {} });
  });

  it('a list with the same content is not "changed", a different list is', async () => {
    const product = await seed();
    await repo.update(later(product, { locationIds: ['loc-1', 'loc-2'], tagIds: ['tag-1', 'tag-2'] }), []);
    const [entry] = await queuedProductEntries();
    expect(Object.hasOwn(entry.payload, 'locationIds')).toBe(false);
    expect(entry.payload.tagIds).toEqual(['tag-1', 'tag-2']);
  });

  it('clearing a value (to null) is a change and is sent as null', async () => {
    const product = await seed();
    await repo.update(later(product, { marginOverride: null }), []);
    const [entry] = await queuedProductEntries();
    expect(entry.payload.marginOverride).toBeNull();
  });

  it('quantity is never sent, even though the stored product has one', async () => {
    const product = await seed();
    const { nextQuantity } = applyStockEvent(0, createAddStockEvent({ productId: product.id, quantity: 4 }).event);
    await db.products.put({ ...product, quantity: nextQuantity });
    const stored = await db.products.get(product.id);
    await repo.update(later(stored, { notes: 'x' }), []);
    const [entry] = await queuedProductEntries();
    expect(Object.hasOwn(entry.payload, 'quantity')).toBe(false);
    expect(Object.hasOwn(createSyncRequest(entry).body, 'quantity')).toBe(false);
  });

  it('the difference is taken from the stored row: a product equal to the stored one queues only id, updatedAt and fieldMutations', async () => {
    const product = await seed();
    await repo.update(later(product, {}), []);
    const [entry] = await queuedProductEntries();
    expect(entry.payload).toEqual({ id: product.id, updatedAt: '2030-01-01T00:00:00.000Z', fieldMutations: {} });
  });

  it('updating a product that is not stored throws and queues nothing', async () => {
    const { product } = createProduct({ name: 'Ghost' });
    await expect(repo.update(product, [])).rejects.toThrow(ProductNotFoundError);
    expect(await db.syncQueue.count()).toBe(0);
  });
});

describe('the create marker (isCreate)', () => {
  it('create() marks its product entry, and no update or stock commit entry is marked', async () => {
    const { product } = createProduct({ ...FIELDS });
    await repo.create(product);
    expect((await queuedProductEntries())[0].isCreate).toBe(true);
    await db.syncQueue.clear();

    await repo.update(later(product, { notes: 'edited' }), []);
    const stockRepo = createStockEventRepository(db);
    const { event } = createAddStockEvent({ productId: product.id, quantity: 2 });
    const { nextQuantity, appliedQuantity } = applyStockEvent(0, event);
    await stockRepo.commit({ event, appliedQuantity, nextQuantity, expectedCurrentQuantity: 0, product: await db.products.get(product.id) });

    const entries = await queuedProductEntries();
    expect(entries).toHaveLength(2);
    expect(entries.some((entry) => Object.hasOwn(entry, 'isCreate'))).toBe(false);
  });
});

describe('create(): still sends the whole product', () => {
  it('the first entry for a product is a full snapshot, so the server can insert it', async () => {
    const { product } = createProduct({ ...FIELDS });
    await repo.create(product);
    const [entry] = await queuedProductEntries();
    expect(entry.payload).toEqual({ ...product, fieldMutations: {} });
    expect(entry.payload.name).toBe('Parle-G');
    expect(entry.payload.notes).toBe('Best seller');
  });
});

describe('stockEventRepository.commit(): the product entry carries id and quantity only', () => {
  it('an ADD commit queues { id, quantity } for the product, so a stale copy of its other fields never travels', async () => {
    const product = await seed();
    const stockRepo = createStockEventRepository(db);
    const { event } = createAddStockEvent({ productId: product.id, quantity: 7 });
    const { nextQuantity, appliedQuantity } = applyStockEvent(product.quantity, event);
    await stockRepo.commit({ event, appliedQuantity, nextQuantity, expectedCurrentQuantity: product.quantity, product });

    const [entry] = await queuedProductEntries();
    expect(entry.payload).toEqual({ id: product.id, quantity: 7 });
    const { body } = createSyncRequest(entry);
    expect(body).toEqual({ id: product.id }); // quantity is stripped on the way out
    expect((await db.products.get(product.id)).quantity).toBe(7);
    expect((await db.products.get(product.id)).notes).toBe('Best seller'); // the local row is untouched
  });
});

describe('update() never writes the caller\'s copy of quantity', () => {
  // A stock event committed in another tab AFTER the caller read its product but
  // BEFORE update()'s transaction. The hook runs it right after update()'s first
  // read (the one taken before the transaction), so the row has moved by the time
  // the transaction reads it.
  async function updateWithStockCommittedInBetween(product, patch, quantityNow) {
    const originalGet = db.products.get.bind(db.products);
    let reads = 0;
    db.products.get = async (id) => {
      const found = await originalGet(id);
      reads += 1;
      if (reads === 1) await db.products.update(id, { quantity: quantityNow });
      return found;
    };
    try {
      return await repo.update(later(product, patch), []);
    } finally {
      db.products.get = originalGet;
    }
  }

  it('keeps the quantity stored at the moment of the update, not the caller\'s older copy', async () => {
    const product = await seed();
    await db.products.update(product.id, { quantity: 5 });
    const callersCopy = await db.products.get(product.id); // quantity 5
    const result = await updateWithStockCommittedInBetween(callersCopy, { notes: 'edited' }, 9);

    const stored = await db.products.get(product.id);
    expect(stored.quantity).toBe(9);
    expect(stored.notes).toBe('edited'); // the metadata change still applied
    expect(result.quantity).toBe(9);
    const [entry] = await queuedProductEntries();
    expect(Object.hasOwn(entry.payload, 'quantity')).toBe(false);
  });

  it('a deliberate quantity change is still rejected before anything is written', async () => {
    const product = await seed();
    await expect(repo.update(later(product, { quantity: 50 }), [])).rejects.toThrow(/quantity/i);
    expect(await db.syncQueue.count()).toBe(0);
  });
});
