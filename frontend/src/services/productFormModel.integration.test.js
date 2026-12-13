import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Dexie from 'dexie';
import { createDatabase } from '../data/db/schema.js';
import { createProductRepository } from '../data/repositories/productRepository.js';
import { createClassificationRepository } from '../data/repositories/classificationRepository.js';
import { createStockEventRepository } from '../data/repositories/stockEventRepository.js';
import { createProductService } from './productService.js';
import { createStockEventService } from './stockEventService.js';
import { createSyncRequest } from '../data/sync/syncRequest.js';
import {
  emptyFormValues,
  formValuesFromProduct,
  validateFormValues,
  buildCreateInput,
  buildEditPatch
} from '../domain/product/productFormModel.js';

// The form model through the REAL services and repositories (#33A). The point: an edit
// built by buildEditPatch reaches the sync queue as the changed fields only, so rebuilding
// the form can never turn an edit into a full-object update, which is what lets a device
// with an older copy overwrite another device's change.

let db;
let productService;
let stockService;
beforeEach(() => {
  db = createDatabase();
  const productRepository = createProductRepository(db);
  productService = createProductService(productRepository, createClassificationRepository(db));
  stockService = createStockEventService(createStockEventRepository(db), productRepository);
});
afterEach(async () => {
  vi.useRealTimers();
  if (db.isOpen()) db.close();
  await db.delete();
});

// updatedAt has millisecond resolution and the queued patch carries only what changed, so two
// writes in the same millisecond leave it out. Tests that expect it move the clock between writes.
// Only Date is faked: fake-indexeddb keeps its real scheduling.
function clockAt(second) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(Date.UTC(2026, 11, 4, 10, 0, second)));
}

const productEntries = async () => (await db.syncQueue.orderBy('localId').toArray()).filter((e) => e.entityType === 'product');

async function richProduct() {
  const values = {
    ...emptyFormValues('2026-12-04'),
    name: 'Parle-G', notes: 'Best seller', categoryId: 'cat-1', unitId: 'unit-1', locationIds: ['loc-1', 'loc-2'], tagIds: ['tag-1'],
    sellingPrice: '10.50', marginOverride: '20', lowStockThreshold: '3', openingQuantity: '24', openingCost: '8.5'
  };
  expect(validateFormValues(values, { mode: 'create' }).errors).toEqual({});
  const { fields, openingStock } = buildCreateInput(values);
  const { product, errors } = await stockService.createProductWithOpeningStock({ fields, openingStock });
  expect(errors).toEqual([]);
  await db.syncQueue.clear();
  return product;
}

// What the screen does on Save: patch from the form, applied to the latest stored product.
async function saveEdit(product, change) {
  const values = { ...formValuesFromProduct(product), ...change };
  expect(validateFormValues(values, { mode: 'edit' }).errors).toEqual({});
  const patch = buildEditPatch(product, values);
  const { errors } = await productService.applyProductEdit(product.id, patch);
  return { patch, errors };
}

describe('creating from the form', () => {
  it('a name alone creates a product with no stock and one queued create', async () => {
    const values = { ...emptyFormValues('2026-12-04'), name: 'Plain' };
    expect(validateFormValues(values, { mode: 'create' }).errors).toEqual({});
    const { fields, openingStock } = buildCreateInput(values);
    const { product, event, errors } = await stockService.createProductWithOpeningStock({ fields, openingStock });
    expect(errors).toEqual([]);
    expect(event).toBeNull();
    expect((await db.products.get(product.id)).quantity).toBe(0);
    expect(await productEntries()).toHaveLength(1);
  });

  it('every field and an opening stock arrive as typed: product, ADD event with cost and date, and the queue', async () => {
    const product = await richProduct();
    const stored = await db.products.get(product.id);
    expect(stored).toMatchObject({ name: 'Parle-G', notes: 'Best seller', categoryId: 'cat-1', unitId: 'unit-1', locationIds: ['loc-1', 'loc-2'], tagIds: ['tag-1'], sellingPrice: 10.5, marginOverride: 20, lowStockThreshold: 3, quantity: 24 });
    const history = await stockService.getHistory(product.id);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ type: 'ADD', quantity: 24, costPerUnit: 8.5, purchaseDate: '2026-12-04' });
  });
});

describe('editing from the form sends only what changed', () => {
  it('opening a product and saving without a change writes and queues nothing', async () => {
    const product = await richProduct();
    const { patch } = await saveEdit(product, {});
    expect(patch).toEqual({});
    expect(await db.syncQueue.count()).toBe(0);
  });

  it('changing only the notes queues id, notes, updatedAt and nothing else', async () => {
    clockAt(0);
    const product = await richProduct();
    clockAt(1);
    const { patch, errors } = await saveEdit(product, { notes: 'Now with notes' });
    expect(errors).toEqual([]);
    expect(patch).toEqual({ notes: 'Now with notes' });

    const [entry] = await productEntries();
    expect(Object.keys(entry.payload).sort()).toEqual(['fieldMutations', 'id', 'notes', 'updatedAt']);
    expect(entry.payload.fieldMutations).toEqual({});
    expect(await db.products.get(product.id)).toMatchObject({ notes: 'Now with notes', unitId: 'unit-1', sellingPrice: 10.5, lowStockThreshold: 3, quantity: 24 });
  });

  it('what reaches the wire for a notes-only edit has no unit, threshold, margin or quantity to overwrite anything', async () => {
    const product = await richProduct();
    await saveEdit(product, { notes: 'Wire check' });
    const [entry] = await productEntries();
    const { body } = createSyncRequest(entry);
    for (const field of ['unitId', 'lowStockThreshold', 'lowStockDisabled', 'marginOverride', 'photoRef', 'latestPurchaseDate', 'quantity', 'name', 'categoryId', 'sellingPrice']) {
      expect(Object.hasOwn(body, field), field).toBe(false);
    }
  });

  it('changing a tracked and an untracked field together sends exactly those two, with the tracked one stamped', async () => {
    clockAt(0);
    const product = await richProduct();
    clockAt(1);
    const { patch } = await saveEdit(product, { sellingPrice: '12', unitId: 'unit-2' });
    expect(patch).toEqual({ sellingPrice: 12, unitId: 'unit-2' });

    const [entry] = await productEntries();
    expect(Object.keys(entry.payload).sort()).toEqual(['fieldMutations', 'id', 'sellingPrice', 'unitId', 'updatedAt']);
    expect(Object.keys(entry.payload.fieldMutations)).toEqual(['sellingPrice']);
  });

  it('checking and unchecking the same location leaves the product and the queue untouched', async () => {
    const product = await richProduct();
    const toggled = { locationIds: ['loc-2', 'loc-1'] }; // same members, another order
    const { patch } = await saveEdit(product, toggled);
    expect(patch).toEqual({});
    expect(await db.syncQueue.count()).toBe(0);
  });

  it('removing a tag changes only the tags, and queues a change event for it', async () => {
    clockAt(0);
    const product = await richProduct();
    clockAt(1);
    await saveEdit(product, { tagIds: [] });
    const [entry] = await productEntries();
    expect(Object.keys(entry.payload).sort()).toEqual(['fieldMutations', 'id', 'tagIds', 'updatedAt']);
    expect(entry.payload.tagIds).toEqual([]);
    expect((await db.syncQueue.toArray()).filter((e) => e.entityType === 'productChangeEvent')).toHaveLength(1);
  });

  it('an edit never touches the quantity, even with stock added meanwhile in another tab', async () => {
    const product = await richProduct();
    await stockService.addStock({ productId: product.id, quantity: 6 }); // the form was opened before this
    await db.syncQueue.clear();
    await saveEdit(product, { notes: 'Edited after stock moved' }); // `product` still says 24
    expect((await db.products.get(product.id)).quantity).toBe(30);
  });
});

describe('the patch is applied to the product as stored now, not to the copy the form holds', () => {
  it('a field another tab changed after the form opened survives an edit of a different field, locally and on the wire', async () => {
    clockAt(0);
    const product = await richProduct(); // the form's copy: unit-1, notes 'Best seller'
    clockAt(1);
    await productService.applyProductEdit(product.id, { unitId: 'unit-other-tab' }); // another tab, meanwhile
    await db.syncQueue.clear();

    clockAt(2);
    await saveEdit(product, { notes: 'Edited from the older form' }); // the form still thinks the unit is unit-1
    expect(await db.products.get(product.id)).toMatchObject({ notes: 'Edited from the older form', unitId: 'unit-other-tab' });
    const [entry] = await productEntries();
    expect(Object.keys(entry.payload).sort()).toEqual(['fieldMutations', 'id', 'notes', 'updatedAt']);
  });

  it('change history records the real previous value, not the form\'s old copy', async () => {
    const product = await richProduct();
    await productService.applyProductEdit(product.id, { sellingPrice: 11 }); // another tab: 10.5 -> 11
    await db.syncQueue.clear();
    await saveEdit(product, { sellingPrice: '12' }); // the form opened when the price was 10.5
    // The queue was cleared before this edit, so it holds only this edit's change events.
    const events = (await db.syncQueue.toArray()).filter((e) => e.entityType === 'productChangeEvent').map((e) => e.payload);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ field: 'sellingPrice', oldValue: 11, newValue: 12 });
  });

  it('an empty patch writes nothing and queues nothing', async () => {
    const product = await richProduct();
    const result = await productService.applyProductEdit(product.id, {});
    expect(result.errors).toEqual([]);
    expect(result.product.id).toBe(product.id);
    expect(await db.syncQueue.count()).toBe(0);
  });

  it('a product that no longer exists is an error, and nothing is written', async () => {
    await expect(productService.applyProductEdit('no-such-product', { notes: 'x' })).rejects.toThrow(/no-such-product|not found/i);
    expect(await db.syncQueue.count()).toBe(0);
  });

  it('a patch that fails the domain rules is reported and writes nothing', async () => {
    const product = await richProduct();
    const { errors } = await productService.applyProductEdit(product.id, { marginOverride: 150 });
    expect(errors).toEqual(['Margin must be below 100%.']);
    expect(await db.syncQueue.count()).toBe(0);
    expect((await db.products.get(product.id)).marginOverride).toBe(20);
  });
});

describe('two edits at the same moment are applied one after the other, and both survive', () => {
  // A second tab is a second connection to the same IndexedDB database.
  async function otherTab() {
    const otherDb = createDatabase();
    await otherDb.open();
    const productRepository = createProductRepository(otherDb);
    return { otherDb, productService: createProductService(productRepository, createClassificationRepository(otherDb)) };
  }

  it('three quick saves of different fields from one tab all land', async () => {
    const product = await richProduct();
    await Promise.all([
      productService.applyProductEdit(product.id, { notes: 'new notes' }),
      productService.applyProductEdit(product.id, { unitId: 'unit-2' }),
      productService.applyProductEdit(product.id, { sellingPrice: 12 })
    ]);
    expect(await db.products.get(product.id)).toMatchObject({ notes: 'new notes', unitId: 'unit-2', sellingPrice: 12, quantity: 24 });
    expect((await productEntries())).toHaveLength(3);
  });

  it('two tabs saving different fields at the same moment both land', async () => {
    const product = await richProduct();
    const { otherDb, productService: tabB } = await otherTab();
    try {
      await Promise.all([
        productService.applyProductEdit(product.id, { notes: 'from tab A' }),
        tabB.applyProductEdit(product.id, { lowStockThreshold: 9 })
      ]);
      expect(await db.products.get(product.id)).toMatchObject({ notes: 'from tab A', lowStockThreshold: 9 });
    } finally {
      otherDb.close();
    }
  });

  it('another field changed between the first read and the write is not lost', async () => {
    const product = await richProduct();
    const { otherDb, productService: tabB } = await otherTab();
    try {
      // The moment the edit has read the product, another tab starts saving a different field.
      // (Dexie's reading hook fires inside the transaction, as the row is read.)
      let other;
      const onRead = (row) => {
        // ignoreTransaction: the other tab's save is its own transaction on its own connection,
        // not part of this one.
        if (!other && row?.id === product.id) other = Dexie.ignoreTransaction(() => tabB.applyProductEdit(product.id, { unitId: 'unit-from-tab-B' }));
        return row;
      };
      db.products.hook('reading', onRead);
      try {
        await productService.applyProductEdit(product.id, { notes: 'from tab A' });
      } finally {
        db.products.hook('reading').unsubscribe(onRead);
      }
      expect(other).toBeDefined(); // the other save really did start mid-edit
      await other;
      expect(await db.products.get(product.id)).toMatchObject({ notes: 'from tab A', unitId: 'unit-from-tab-B' });
    } finally {
      otherDb.close();
    }
  });

  it('two edits of the same field chain their change events: the second starts from where the first ended', async () => {
    const product = await richProduct();
    const { otherDb, productService: tabB } = await otherTab();
    try {
      await Promise.all([
        productService.applyProductEdit(product.id, { sellingPrice: 11 }),
        tabB.applyProductEdit(product.id, { sellingPrice: 12 })
      ]);
      const changes = (await db.syncQueue.orderBy('localId').toArray())
        .filter((e) => e.entityType === 'productChangeEvent')
        .map((e) => e.payload);
      expect(changes).toHaveLength(2);
      expect(changes[0].oldValue).toBe(10.5);
      expect(changes[1].oldValue).toBe(changes[0].newValue); // no event claims a stale previous value
      expect((await db.products.get(product.id)).sellingPrice).toBe(changes[1].newValue);
    } finally {
      otherDb.close();
    }
  });

  it('an edit that fails a rule writes nothing and does not disturb a concurrent good edit', async () => {
    const product = await richProduct();
    const [bad, good] = await Promise.all([
      productService.applyProductEdit(product.id, { marginOverride: 500 }),
      productService.applyProductEdit(product.id, { notes: 'fine' })
    ]);
    expect(bad.errors).toEqual(['Margin must be below 100%.']);
    expect(good.errors).toEqual([]);
    expect(await db.products.get(product.id)).toMatchObject({ marginOverride: 20, notes: 'fine' });
  });
});
