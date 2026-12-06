// Two devices, one real server (#33A). The most important thing this file proves:
// a device holding an OLDER copy of a product must not undo another device's change
// when it syncs afterwards.
//
// This is end to end. Each "device" is the REAL frontend (its product and stock
// services and repositories over its own IndexedDB, via fake-indexeddb); what it
// queues is turned into HTTP requests by the frontend's real createSyncRequest, and
// those requests go through the REAL backend app and a real MongoDB. Nothing about
// the merge is re-implemented here. The devices run one after the other, which is
// enough because each only produces queue entries; what matters is the order they
// arrive at the server, and that is controlled explicitly.
//
// It loads the frontend's source from ../../frontend, so it needs the frontend's
// dependencies installed (CI installs both). If they are missing the whole file is
// skipped with a message instead of failing on an import.

import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import request from 'supertest';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/testDb.js';
import { createApp } from '../src/app.js';
import { signAccessToken } from '../src/services/tokenService.js';
import { Product } from '../src/models/productModel.js';

const FRONTEND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../frontend');
const frontendInstalled = ['dexie', 'fake-indexeddb'].every((name) => existsSync(path.join(FRONTEND, 'node_modules', name)));
const load = (relative) => import(pathToFileURL(path.join(FRONTEND, relative)).href);

const SECRET = 'test-secret';
const OWNER = 'two-device-owner';
const AUTH = { Authorization: `Bearer ${signAccessToken({ userId: OWNER, secret: SECRET, expiresIn: '15m' })}` };

describe('two devices syncing one product', { skip: frontendInstalled ? false : 'the frontend dependencies are not installed' }, () => {
  let app;
  let createDatabase;
  let createProductRepository;
  let createClassificationRepository;
  let createStockEventRepository;
  let createProductService;
  let createStockEventService;
  let createSyncRequest;

  before(async () => {
    await connectTestDb();
    await load('node_modules/fake-indexeddb/auto/index.js'); // provides indexedDB for Dexie
    ({ createDatabase } = await load('src/data/db/schema.js'));
    ({ createProductRepository } = await load('src/data/repositories/productRepository.js'));
    ({ createClassificationRepository } = await load('src/data/repositories/classificationRepository.js'));
    ({ createStockEventRepository } = await load('src/data/repositories/stockEventRepository.js'));
    ({ createProductService } = await load('src/services/productService.js'));
    ({ createStockEventService } = await load('src/services/stockEventService.js'));
    ({ createSyncRequest } = await load('src/data/sync/syncRequest.js'));
    app = createApp({ jwtAccessSecret: SECRET });
  });
  after(disconnectTestDb);
  beforeEach(clearTestDb);

  // Run one device's work against its own database. `startRow` is the copy of the
  // product that device last synced (null for the first device, which creates it).
  async function device(startRow, work) {
    const db = createDatabase();
    try {
      await db.open();
      if (startRow) await db.products.put(startRow);
      const productRepository = createProductRepository(db);
      const productService = createProductService(productRepository, createClassificationRepository(db));
      const stockService = createStockEventService(createStockEventRepository(db), productRepository);
      const result = await work({ productService, stockService, row: () => db.products.toArray().then((rows) => rows[0]) });
      return { entries: await db.syncQueue.orderBy('localId').toArray(), row: (await db.products.toArray())[0], result };
    } finally {
      db.close();
      await db.delete();
    }
  }

  // Send queued entries to the server, in order, exactly as the sync layer would.
  async function deliver(entries) {
    for (const entry of entries) {
      const { method, path: url, body } = createSyncRequest(entry);
      const res = await request(app)[method.toLowerCase()](url).set(AUTH).send(body);
      assert.equal(res.status, 200, `${entry.entityType} ${url}: ${JSON.stringify(res.body)}`);
    }
  }

  const serverProduct = (id) => Product.findOne({ _id: id, ownerId: OWNER }).lean();

  // The product as both devices last saw it, already on the server.
  async function syncedProduct() {
    const origin = await device(null, ({ productService }) =>
      productService.createProduct({
        name: 'Parle-G', notes: 'original notes', categoryId: 'cat-0', unitId: 'unit-0',
        lowStockThreshold: 5, marginOverride: 20, sellingPrice: 10
      })
    );
    assert.deepEqual(origin.result.errors, []);
    await deliver(origin.entries);
    return origin.row;
  }

  const edit = (patch) => async ({ productService, row }) => {
    const { errors } = await productService.updateProduct(await row(), patch);
    assert.deepEqual(errors, []);
  };

  test('A changes the category, then a stale B changes the notes: A\'s category survives', async () => {
    const base = await syncedProduct();
    const a = await device(base, edit({ categoryId: 'cat-A' }));
    const b = await device(base, edit({ notes: 'notes from B' }));

    await deliver(a.entries);
    await deliver(b.entries); // B arrives after A, holding the old category

    const server = await serverProduct(base.id);
    assert.equal(server.categoryId, 'cat-A');
    assert.equal(server.notes, 'notes from B');
  });

  test('A changes the unit, then a stale B changes the notes: A\'s unit survives (a field with no per-field timestamp)', async () => {
    const base = await syncedProduct();
    const a = await device(base, edit({ unitId: 'unit-A' }));
    const b = await device(base, edit({ notes: 'notes from B' }));

    await deliver(a.entries);
    await deliver(b.entries);

    const server = await serverProduct(base.id);
    assert.equal(server.unitId, 'unit-A');
    assert.equal(server.notes, 'notes from B');
  });

  test('the same holds in the other arrival order', async () => {
    const base = await syncedProduct();
    const a = await device(base, edit({ unitId: 'unit-A' }));
    const b = await device(base, edit({ notes: 'notes from B' }));

    await deliver(b.entries);
    await deliver(a.entries);

    const server = await serverProduct(base.id);
    assert.equal(server.unitId, 'unit-A');
    assert.equal(server.notes, 'notes from B');
  });

  test('simultaneous changes to different untracked fields both survive', async () => {
    const base = await syncedProduct();
    const a = await device(base, edit({ lowStockThreshold: 12, unitId: 'unit-A' }));
    const b = await device(base, edit({ marginOverride: 35, notes: 'notes from B' }));

    await Promise.all([deliver(a.entries), deliver(b.entries)]);

    const server = await serverProduct(base.id);
    assert.equal(server.lowStockThreshold, 12);
    assert.equal(server.unitId, 'unit-A');
    assert.equal(server.marginOverride, 35);
    assert.equal(server.notes, 'notes from B');
  });

  test('a stale device adding stock does not undo another device\'s edits, and the stock still counts', async () => {
    const base = await syncedProduct();
    const a = await device(base, edit({ notes: 'notes from A', unitId: 'unit-A', lowStockThreshold: 9 }));
    const b = await device(base, async ({ stockService }) => {
      const { errors } = await stockService.addStock({ productId: base.id, quantity: 6 });
      assert.deepEqual(errors, []);
    });

    await deliver(a.entries);
    await deliver(b.entries);

    const server = await serverProduct(base.id);
    assert.equal(server.notes, 'notes from A');
    assert.equal(server.unitId, 'unit-A');
    assert.equal(server.lowStockThreshold, 9);
    assert.equal(server.quantity, 6);
  });

  test('the same untracked field changed on both devices: the later arrival wins (the current contract; inbound sync will revisit it)', async () => {
    const base = await syncedProduct();
    const a = await device(base, edit({ notes: 'notes from A' }));
    const b = await device(base, edit({ notes: 'notes from B' }));

    await deliver(a.entries);
    await deliver(b.entries);

    assert.equal((await serverProduct(base.id)).notes, 'notes from B');
  });
});
