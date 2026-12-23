// #39 slice 3: the read-only change-log verifier. It must catch each kind of damage a backfill or a
// bad deploy could leave, and must never write.

import { test, describe, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import mongoose from 'mongoose';
import request from 'supertest';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/testDb.js';
import { createApp } from '../src/app.js';
import { signAccessToken } from '../src/services/tokenService.js';
import { Change, ChangeCounter } from '../src/models/changeLogModel.js';
import { Product } from '../src/models/productModel.js';
import { StockEvent } from '../src/models/stockEventModel.js';
import { createProductService } from '../src/services/productService.js';
import { verifyChangeLog, checkIndexes, makeReadOnly } from '../src/scripts/verifyChangeLog.js';
import { connectFailureMessage } from '../src/scripts/connectFailure.js';
import { plain } from './helpers/plainOutput.js';

const CONFIG = { jwtAccessSecret: 'test-secret' };
const A = 'owner-a';
const app = createApp(CONFIG);
const put = (path, body) => request(app).put(`/api/${path}`)
  .set({ Authorization: `Bearer ${signAccessToken({ userId: A, secret: CONFIG.jwtAccessSecret, expiresIn: '15m' })}` }).send(body);
const verify = async () => (await verifyChangeLog({ only: A })).owners[0];

describe('verifyChangeLog', () => {
  before(connectTestDb);
  after(disconnectTestDb);
  beforeEach(async () => {
    await clearTestDb();
    await put('products/p1', { name: 'Biscuit' });
    await put('units/u1', { name: 'Kg' });
    await put('stock-events/e1', { id: 'e1', productId: 'p1', type: 'ADD', quantity: 5, expectedCurrentQuantity: 0, costPerUnit: null, purchaseDate: '2026-12-13', recordedAt: '2026-12-13T10:00:00.000Z', comment: null, reversalOf: null, reversedBy: null });
  });

  test('a log built by ordinary writes verifies clean', async () => {
    const r = await verify();
    assert.equal(r.ok, true);
    assert.deepEqual([r.entries, r.counter, r.lastRev, r.gaps, r.unlogged, r.stale], [3, 3, 3, 0, 0, 0]);
    assert.equal((await verifyChangeLog()).ok, true); // and with no owner given
  });

  test('a document changed without going through the log is reported stale', async () => {
    await Product.collection.updateOne({ _id: 'p1' }, { $set: { notes: 'sneaked in' } });
    const r = await verify();
    assert.equal(r.ok, false);
    assert.equal(r.stale, 1);
  });

  test('a document with no entry is reported unlogged', async () => {
    const now = new Date();
    await Product.collection.insertOne({ _id: 'legacy', ownerId: A, name: 'Old', quantity: 0, archived: false, fieldTimestamps: {}, createdAt: now, updatedAt: now });
    const r = await verify();
    assert.equal(r.ok, false);
    assert.equal(r.unlogged, 1);
  });

  test('a counter with no epoch is a problem, with the example named, and the check stays read-only', async () => {
    await ChangeCounter.collection.updateOne({ _id: A }, { $unset: { epoch: '' } });
    const before = await ChangeCounter.collection.findOne({ _id: A });
    const r = await verify();
    assert.equal(r.ok, false);
    assert.equal(r.noEpoch, 1);
    assert.ok(r.examples.some((e) => /no epoch/.test(e)));
    assert.deepEqual(await ChangeCounter.collection.findOne({ _id: A }), before); // reported, not repaired
  });

  test('a null epoch counts as missing, and a log with an epoch is clean', async () => {
    assert.equal((await verify()).noEpoch, 0);
    await ChangeCounter.collection.updateOne({ _id: A }, { $set: { epoch: null } });
    assert.equal((await verify()).noEpoch, 1);
  });

  test('an owner with no counter has nothing to stamp', async () => {
    const r = (await verifyChangeLog({ only: 'nobody' })).owners[0];
    assert.deepEqual([r.ok, r.noEpoch, r.counter, r.epoch], [true, 0, null, null]);
  });

  test('a missing revision is a gap', async () => {
    await Change.collection.deleteOne({ ownerId: A, rev: 2 });
    const r = await verify();
    assert.equal(r.ok, false);
    assert.ok(r.gaps >= 1);
  });

  test('a counter ahead of the log is reported, because head could never be reached', async () => {
    await ChangeCounter.updateOne({ _id: A }, { $inc: { rev: 1 } });
    const r = await verify();
    assert.equal(r.ok, false);
    assert.ok(r.gaps >= 1);
  });

  test('an entry holding more than three documents is reported', async () => {
    const doc = (i) => ({ kind: 'units', docId: `x${i}`, doc: { _id: `x${i}` } });
    await Change.collection.insertOne({ ownerId: A, rev: 4, docs: [1, 2, 3, 4].map(doc) });
    await ChangeCounter.updateOne({ _id: A }, { $set: { rev: 4 } });
    assert.equal((await verify()).badSize, 1);
  });

  test('a mismatch caused by a write landing in between is re-read and not reported', async (t) => {
    await Product.collection.updateOne({ _id: 'p1' }, { $set: { notes: 'raw' } }); // looks stale on the first pass
    const realFindOne = Product.findOne.bind(Product);
    let landed = false;
    t.mock.method(Product, 'findOne', (...args) => {
      const query = realFindOne(...args);
      const lean = query.lean.bind(query);
      if (landed) return query;
      query.lean = () => ({
        // a live write lands before the re-read runs: the document and the log agree again
        then: (ok, fail) => {
          landed = true;
          return createProductService(Product).upsert(A, 'p1', { notes: 'live' }).then(() => lean()).then(ok, fail);
        }
      });
      return query;
    });
    const r = await verify();
    assert.equal(landed, true);
    assert.equal(r.stale, 0);
    assert.equal(r.ok, true);
  });

  describe('--preflight checks', () => {
    test('the required indexes exist and no event has two reversals', async () => {
      await Promise.all([Change.init(), StockEvent.init()]);
      const r = await checkIndexes();
      assert.equal(r.ok, true, JSON.stringify(r));
    });

    test('a missing index and duplicate reversals are both reported', async () => {
      await StockEvent.init();
      await StockEvent.collection.dropIndex('ownerId_1_reversalOf_1');
      const reversal = (id) => ({ _id: id, ownerId: A, productId: 'p1', type: 'REMOVE', quantity: 1, appliedQuantity: 1, recordedAt: new Date(), reversalOf: 'e1', reversedBy: null });
      await StockEvent.collection.insertMany([reversal('r1'), reversal('r2')]);
      try {
        const r = await checkIndexes();
        assert.equal(r.ok, false);
        assert.equal(r.indexes.find((i) => i.collection === 'stockEvents').present, false);
        assert.equal(r.duplicateReversals.length, 1);
        assert.deepEqual(r.duplicateReversals[0].ids.sort(), ['r1', 'r2']);
      } finally {
        await StockEvent.collection.deleteMany({ _id: { $in: ['r1', 'r2'] } });
        await StockEvent.syncIndexes();
      }
    });
  });

  test('the command line switches off automatic collection and index creation before connecting', () => {
    const before = [mongoose.get('autoIndex'), mongoose.get('autoCreate')];
    try {
      mongoose.set('autoIndex', true);
      mongoose.set('autoCreate', true);
      makeReadOnly();
      assert.deepEqual([mongoose.get('autoIndex'), mongoose.get('autoCreate')], [false, false]);
    } finally {
      mongoose.set('autoIndex', before[0] ?? true);
      mongoose.set('autoCreate', before[1] ?? true);
    }
  });

  test('a failed connection is one readable line with the credentials removed, not a stack trace', () => {
    const message = connectFailureMessage(new Error('failed to connect to mongodb+srv://admin:s3cret@cluster0.example.net/db\n    at Socket.<anonymous> (file.js:1:1)'));
    assert.match(message, /^Could not connect to MongoDB: /);
    assert.ok(!message.includes('s3cret') && !message.includes('admin'));
    assert.ok(!message.includes('at Socket'));
    assert.match(message, /Network Access/);
  });

  test('both scripts exit with a short message when the database is unreachable', () => {
    for (const script of ['src/scripts/verifyChangeLog.js', 'src/scripts/backfillChanges.js']) {
      const args = script.includes('backfill') ? [script, '--all-writers-log-changes'] : [script];
      const run = spawnSync(process.execPath, args, {
        env: { ...process.env, MONGODB_URI: 'mongodb://127.0.0.1:1/none?serverSelectionTimeoutMS=500' }, encoding: 'utf8', timeout: 30_000
      });
      assert.equal(run.status, 2, `${script}: ${run.stderr.slice(0, 200)}`);
      assert.match(run.stderr, /Could not connect to MongoDB/);
      assert.ok(run.stderr.split('\n').length < 6, `${script} printed a stack trace`);
    }
  });

  test('the command line is read-only: against an empty database it creates nothing', async () => {
    const url = new URL(mongoose.connection.getClient().s.url);
    url.pathname = '/verify_cli_readonly';
    const run = spawnSync(process.execPath, ['src/scripts/verifyChangeLog.js', '--preflight'], {
      env: { ...process.env, MONGODB_URI: url.toString() }, encoding: 'utf8', timeout: 60_000
    });
    // An empty database has no indexes, so the preflight must fail, loudly, without fixing it.
    assert.equal(run.status, 1, plain(run.stdout + run.stderr));
    assert.match(plain(run.stdout), /MISSING/);
    assert.match(plain(run.stdout), /RESULT: FAIL/);
    const created = await mongoose.connection.client.db('verify_cli_readonly').listCollections().toArray();
    assert.deepEqual(created, []);
  });
});
