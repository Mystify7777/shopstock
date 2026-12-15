import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createDatabase } from '../data/db/schema.js';
import { createProductRepository } from '../data/repositories/productRepository.js';
import { createStockEventRepository } from '../data/repositories/stockEventRepository.js';
import { createStockEventService } from './stockEventService.js';

// getCostSummary (#33A): what the product form may say about cost, from real stock
// history over fake-indexeddb.

let db;
let service;
let productRepository;
beforeEach(() => {
  db = createDatabase();
  productRepository = createProductRepository(db);
  service = createStockEventService(createStockEventRepository(db), productRepository);
});
afterEach(async () => {
  if (db.isOpen()) db.close();
  await db.delete();
});

async function newProduct(name = 'Parle-G') {
  const { product } = await service.createProductWithOpeningStock({ fields: { name } });
  return product;
}
const add = (productId, quantity, costPerUnit) => service.addStock({ productId, quantity, costPerUnit });

describe('getCostSummary', () => {
  it('a product with no stock history: coverage none, nothing known', async () => {
    const product = await newProduct();
    expect(await service.getCostSummary(product.id)).toEqual({ latestCost: null, averageKnownCost: null, knownCostQuantity: 0, totalQuantity: 0, coverage: 'none' });
  });

  it('an unknown product id: coverage none, not an error', async () => {
    expect((await service.getCostSummary('no-such-product')).coverage).toBe('none');
  });

  it('every addition has a cost: complete, with the weighted average and the latest cost', async () => {
    const product = await newProduct();
    // "Latest cost" needs distinct recordedAt values (#47).
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-09-01T10:00:00.000Z'));
      await add(product.id, 20, 50);
      vi.setSystemTime(new Date('2026-09-01T10:00:01.000Z'));
      await add(product.id, 10, 55);
    } finally {
      vi.useRealTimers();
    }
    const summary = await service.getCostSummary(product.id);
    expect(summary.coverage).toBe('complete');
    expect(summary.averageKnownCost).toBeCloseTo(51.6667, 4);
    expect(summary.latestCost).toBe(55);
    expect(summary).toMatchObject({ knownCostQuantity: 30, totalQuantity: 30 });
  });

  it('some additions have no cost: partial, and the counts say how much the average covers', async () => {
    const product = await newProduct();
    await add(product.id, 20, 50);
    // "Latest cost" needs distinct recordedAt values (#47).
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 1000 });
    try {
      await add(product.id, 10, 55);
      vi.setSystemTime(Date.now() + 1000);
      await add(product.id, 5, null);
    } finally {
      vi.useRealTimers();
    }
    const summary = await service.getCostSummary(product.id);
    expect(summary.coverage).toBe('partial');
    expect(summary).toMatchObject({ knownCostQuantity: 30, totalQuantity: 35, latestCost: 55 });
    expect(summary.averageKnownCost).toBeCloseTo(51.6667, 4);
  });

  it('no addition has a cost: none, with the units counted and no invented average', async () => {
    const product = await newProduct();
    await add(product.id, 5, null);
    const summary = await service.getCostSummary(product.id);
    expect(summary).toMatchObject({ coverage: 'none', averageKnownCost: null, latestCost: null, knownCostQuantity: 0, totalQuantity: 5 });
  });

  it('removing stock does not change what is known about cost', async () => {
    const product = await newProduct();
    await add(product.id, 20, 50);
    const before = await service.getCostSummary(product.id);
    await service.removeStock({ productId: product.id, quantity: 7 });
    expect(await service.getCostSummary(product.id)).toEqual(before);
  });

  it('an opening stock created with the product counts like any other addition', async () => {
    const { product } = await service.createProductWithOpeningStock({ fields: { name: 'Rice' }, openingStock: { quantity: 24, costPerUnit: 8.5 } });
    expect(await service.getCostSummary(product.id)).toMatchObject({ coverage: 'complete', averageKnownCost: 8.5, latestCost: 8.5, knownCostQuantity: 24, totalQuantity: 24 });
  });

  it('is only about the product asked for', async () => {
    const a = await newProduct('A');
    const b = await newProduct('B');
    await add(a.id, 10, 5);
    expect((await service.getCostSummary(b.id)).coverage).toBe('none');
  });
});
