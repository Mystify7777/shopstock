import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createDatabase } from '../data/db/schema.js';
import { createProductRepository } from '../data/repositories/productRepository.js';
import { createClassificationRepository } from '../data/repositories/classificationRepository.js';
import { createStockEventRepository } from '../data/repositories/stockEventRepository.js';
import { createStockEventService } from './stockEventService.js';
import { createProductService } from './productService.js';

// createProductWithOpeningStock (#33A): real services and repositories over
// fake-indexeddb, nothing mocked.

let db;
let service;
let productService;
beforeEach(() => {
  db = createDatabase();
  const productRepository = createProductRepository(db);
  service = createStockEventService(createStockEventRepository(db), productRepository);
  productService = createProductService(productRepository, createClassificationRepository(db));
});
afterEach(async () => {
  if (db.isOpen()) db.close();
  await db.delete();
});

const counts = async () => ({ products: await db.products.count(), stockEvents: await db.stockEvents.count(), queue: await db.syncQueue.count() });
const NOTHING = { products: 0, stockEvents: 0, queue: 0 };

describe('with opening stock', () => {
  it('creates the product and an ADD event; the quantity is the event\'s, with cost and purchase date on the event', async () => {
    const { product, event, errors } = await service.createProductWithOpeningStock({
      fields: { name: 'Parle-G', notes: 'Best seller', categoryId: 'cat-1', unitId: 'unit-1', sellingPrice: 10 },
      openingStock: { quantity: 24, costPerUnit: 8.5, purchaseDate: '2026-12-04' }
    });
    expect(errors).toEqual([]);
    expect(product).toMatchObject({ name: 'Parle-G', notes: 'Best seller', categoryId: 'cat-1', unitId: 'unit-1', sellingPrice: 10, quantity: 24 });
    expect(event).toMatchObject({ productId: product.id, type: 'ADD', quantity: 24, costPerUnit: 8.5, purchaseDate: '2026-12-04', comment: null, appliedQuantity: 24 });
    expect(typeof event.recordedAt).toBe('string');

    const history = await service.getHistory(product.id);
    expect(history).toHaveLength(1);
    expect(history[0].id).toBe(event.id);
    expect(await service.getLatestKnownCost(product.id)).toBe(8.5);
  });

  it('an opening stock without a cost records an unknown cost, never an invented one', async () => {
    const { product, event } = await service.createProductWithOpeningStock({ fields: { name: 'Salt' }, openingStock: { quantity: 3 } });
    expect(event.costPerUnit).toBeNull();
    expect(await service.getLatestKnownCost(product.id)).toBeNull();
  });

  it('the purchase date defaults to a date and can be set; the comment stays empty unless given', async () => {
    const { event: defaulted } = await service.createProductWithOpeningStock({ fields: { name: 'A' }, openingStock: { quantity: 1 } });
    expect(defaulted.purchaseDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(defaulted.comment).toBeNull();
    const { event: custom } = await service.createProductWithOpeningStock({ fields: { name: 'B' }, openingStock: { quantity: 1, purchaseDate: '2026-01-15', comment: 'First delivery' } });
    expect(custom).toMatchObject({ purchaseDate: '2026-01-15', comment: 'First delivery' });
  });

  it('supports decimal quantities', async () => {
    const { product } = await service.createProductWithOpeningStock({ fields: { name: 'Rice' }, openingStock: { quantity: 2.5 } });
    expect((await db.products.get(product.id)).quantity).toBe(2.5);
  });

  it('queues the product create first, then the stock event, in one go', async () => {
    const { product, event } = await service.createProductWithOpeningStock({ fields: { name: 'Parle-G' }, openingStock: { quantity: 5 } });
    const queue = await db.syncQueue.orderBy('localId').toArray();
    expect(queue.map((e) => [e.entityType, e.entityId, e.isCreate === true])).toEqual([
      ['product', product.id, true],
      ['stockEvent', event.id, false]
    ]);
  });
});

describe('invalid input writes nothing at all', () => {
  const quantities = [0, -3, 'lots', null, undefined, NaN];
  for (const quantity of quantities) {
    it(`an opening quantity of ${String(quantity)} is an error, and no product is created`, async () => {
      const result = await service.createProductWithOpeningStock({ fields: { name: 'Parle-G' }, openingStock: { quantity } });
      expect(result.product).toBeNull();
      expect(result.event).toBeNull();
      expect(result.errors.length).toBeGreaterThan(0);
      expect(await counts()).toEqual(NOTHING);
    });
  }

  it('a product with no name or photo is an error, even with a good opening stock', async () => {
    const result = await service.createProductWithOpeningStock({ fields: { notes: 'nameless' }, openingStock: { quantity: 4 } });
    expect(result.errors).toContain('Product needs a name or photo.');
    expect(await counts()).toEqual(NOTHING);
  });

  it('both problems at once are reported together', async () => {
    const result = await service.createProductWithOpeningStock({ fields: {}, openingStock: { quantity: 0 } });
    expect(result.errors.length).toBeGreaterThanOrEqual(2);
    expect(await counts()).toEqual(NOTHING);
  });

  it('an invalid purchase date is an error', async () => {
    const result = await service.createProductWithOpeningStock({ fields: { name: 'A' }, openingStock: { quantity: 1, purchaseDate: '2026-02-31' } });
    expect(result.errors.length).toBeGreaterThan(0);
    expect(await counts()).toEqual(NOTHING);
  });
});

describe('without opening stock', () => {
  it('is an ordinary create: quantity 0, no event, one marked create entry', async () => {
    const { product, event, errors } = await service.createProductWithOpeningStock({ fields: { name: 'Parle-G' } });
    expect(errors).toEqual([]);
    expect(event).toBeNull();
    expect((await db.products.get(product.id)).quantity).toBe(0);
    const queue = await db.syncQueue.toArray();
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({ entityType: 'product', isCreate: true });
    expect(await db.stockEvents.count()).toBe(0);
  });

  it('an invalid product is an error and writes nothing', async () => {
    const result = await service.createProductWithOpeningStock({ fields: {} });
    expect(result.errors.length).toBeGreaterThan(0);
    expect(await counts()).toEqual(NOTHING);
  });
});

describe('a quantity never comes in through the product fields', () => {
  it('createProductWithOpeningStock rejects a quantity in fields (TypeError) and writes nothing', async () => {
    await expect(service.createProductWithOpeningStock({ fields: { name: 'A', quantity: 5 }, openingStock: { quantity: 5 } })).rejects.toThrow(TypeError);
    await expect(service.createProductWithOpeningStock({ fields: { name: 'A', quantity: 0 } })).rejects.toThrow(/quantity/);
    expect(await counts()).toEqual(NOTHING);
  });

  it('productService.createProduct rejects a quantity, even 0, with the same kind of error updateProduct gives, and writes nothing', async () => {
    await expect(productService.createProduct({ name: 'A', quantity: 5 })).rejects.toThrow(TypeError);
    await expect(productService.createProduct({ name: 'A', quantity: 0 })).rejects.toThrow(/quantity cannot be set through createProduct/);
    expect(await counts()).toEqual(NOTHING);
    const { product } = await productService.createProduct({ name: 'A' });
    await expect(productService.updateProduct(product, { quantity: 9 })).rejects.toThrow(/quantity cannot be set through updateProduct/);
  });

  it('productService.createProduct without a quantity still works as before', async () => {
    const { product, errors } = await productService.createProduct({ name: 'Plain' });
    expect(errors).toEqual([]);
    expect((await db.products.get(product.id)).quantity).toBe(0);
  });
});
