// #39 slice 1: server commit order is authoritative. A stale expectedCurrentQuantity is no
// longer a conflict by itself; an accepted event must take effect by the same amount as on
// the device that made it. Requires MongoDB transactions (tests/helpers/testDb.js).

import { test, describe, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/testDb.js';
import { createApp } from '../src/app.js';
import { signAccessToken } from '../src/services/tokenService.js';
import { Product } from '../src/models/productModel.js';
import { StockEvent } from '../src/models/stockEventModel.js';

const CONFIG = { jwtAccessSecret: 'test-secret' };
const OWNER = 'owner-a-id';
const auth = { Authorization: `Bearer ${signAccessToken({ userId: OWNER, secret: CONFIG.jwtAccessSecret, expiresIn: '15m' })}` };

const seed = (quantity) =>
  Product.create({ _id: 'p', ownerId: OWNER, name: 'x', quantity, archived: false, createdAt: new Date(), updatedAt: new Date() });

function send(id, type, quantity, expectedCurrentQuantity, extra = {}) {
  return request(createApp(CONFIG))
    .put(`/api/stock-events/${id}`)
    .set(auth)
    .send({ id, productId: 'p', type, quantity, expectedCurrentQuantity, recordedAt: '2026-12-13T10:00:00.000Z', ...extra });
}
const quantity = async () => (await Product.findById('p').lean()).quantity;
const stored = (id) => StockEvent.findById(id).lean();

function assertConflict(res, code = 'QUANTITY_CONSISTENCY_CONFLICT') {
  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, code);
}

describe('stock event rule', () => {
  before(async () => {
    await connectTestDb();
    await StockEvent.init(); // the unique index must exist before it is tested
  });
  after(disconnectTestDb);
  beforeEach(clearTestDb);

  test('two devices adding from the same starting quantity both apply', async () => {
    await seed(10);
    assert.equal((await send('a', 'ADD', 5, 10)).status, 200);
    assert.equal((await send('b', 'ADD', 2, 10)).status, 200);
    assert.equal(await quantity(), 17);
  });

  test('a removal that fits applies in full despite a stale expected quantity', async () => {
    await seed(20);
    const res = await send('r', 'REMOVE', 3, 10);
    assert.equal(res.status, 200);
    assert.equal(res.body.appliedQuantity, 3);
    assert.equal(await quantity(), 17);
  });

  test('a removal that no longer fits is rejected, not clamped, and stores nothing', async () => {
    await seed(2);
    assertConflict(await send('r', 'REMOVE', 3, 10));
    assert.equal(await quantity(), 2);
    assert.equal(await stored('r'), null);
  });

  test('a confirmed over-removal is clamped when the server holds the confirmed quantity', async () => {
    await seed(5);
    const res = await send('r', 'REMOVE', 8, 5);
    assert.equal(res.status, 200);
    assert.equal(res.body.appliedQuantity, 5);
    assert.equal(await quantity(), 0);
  });

  test('a confirmed over-removal is rejected when the server holds less', async () => {
    await seed(3);
    assertConflict(await send('r', 'REMOVE', 8, 5));
    assert.equal(await quantity(), 3);
  });

  // The device recorded appliedQuantity 5. Applying 8 here would break its later reversal.
  test('a confirmed over-removal is rejected when the server holds more, even if 8 would fit', async () => {
    await seed(10);
    assertConflict(await send('r', 'REMOVE', 8, 5));
    assert.equal(await quantity(), 10);
  });

  test('arrival order matters when someone over-removes', async () => {
    await seed(5);
    await send('add', 'ADD', 5, 5);
    assertConflict(await send('out', 'REMOVE', 8, 5));
    assert.equal(await quantity(), 10);

    await clearTestDb();
    await seed(5);
    assert.equal((await send('out', 'REMOVE', 8, 5)).status, 200);
    assert.equal((await send('add', 'ADD', 5, 5)).status, 200);
    assert.equal(await quantity(), 5);
  });

  test('reversing a clamped removal restores what was applied, after other stock changed', async () => {
    await seed(5);
    await send('out', 'REMOVE', 8, 5);
    await send('add', 'ADD', 4, 0);
    const res = await send('undo', 'ADD', 5, 0, { reversalOf: 'out' });
    assert.equal(res.status, 200);
    assert.equal(await quantity(), 9);
  });

  test('a reversal of an ADD is never clamped; the original stays reversible and the same id succeeds later', async () => {
    await seed(0);
    await send('a', 'ADD', 5, 0);
    await send('out', 'REMOVE', 3, 5);

    assertConflict(await send('undo', 'REMOVE', 5, 5, { reversalOf: 'a' }));
    assert.equal(await quantity(), 2);
    assert.equal((await stored('a')).reversedBy, null);
    assert.equal(await stored('undo'), null);

    await send('more', 'ADD', 10, 2);
    assert.equal((await send('undo', 'REMOVE', 5, 5, { reversalOf: 'a' })).status, 200);
    assert.equal(await quantity(), 7);
    assert.equal((await stored('a')).reversedBy, 'undo');
  });

  test('concurrent reversals of one event: exactly one wins, the rest are ALREADY_REVERSED', async () => {
    await seed(0);
    await send('a', 'ADD', 5, 0);
    const results = await Promise.all([1, 2, 3, 4, 5].map((i) => send(`undo-${i}`, 'REMOVE', 5, 5, { reversalOf: 'a' })));
    assert.equal(results.filter((r) => r.status === 200).length, 1);
    for (const loser of results.filter((r) => r.status !== 200)) assertConflict(loser, 'ALREADY_REVERSED');
    assert.equal(await quantity(), 0);
  });

  test('the database refuses a second reversal of the same event', async () => {
    const reversal = (id) => ({ _id: id, ownerId: OWNER, productId: 'p', type: 'REMOVE', quantity: 1, appliedQuantity: 1, recordedAt: new Date(), reversalOf: 'a', reversedBy: null });
    await StockEvent.create(reversal('one'));
    await assert.rejects(StockEvent.create(reversal('two')), (err) => err.code === 11000);
  });
});
