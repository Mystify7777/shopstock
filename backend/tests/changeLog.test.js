// #39 slice 3: the per-owner change log -- what gets logged, what must not be, and that the
// counter, the documents and the log move together. Real MongoDB (tests/helpers/testDb.js).

import { test, describe, before, beforeEach, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import mongoose from 'mongoose';
import request from 'supertest';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/testDb.js';
import { createApp } from '../src/app.js';
import { plain } from './helpers/plainOutput.js';
import { signAccessToken } from '../src/services/tokenService.js';
import { Change, ChangeCounter } from '../src/models/changeLogModel.js';
import { Product } from '../src/models/productModel.js';
import { StockEvent } from '../src/models/stockEventModel.js';
import { Unit } from '../src/models/classificationModel.js';
import { runLoggedWrite } from '../src/services/loggedWrite.js';
import { createProductService } from '../src/services/productService.js';
import { orderedRace } from './helpers/orderedRace.js';

const CONFIG = { jwtAccessSecret: 'test-secret' };
const A = 'owner-a';
const B = 'owner-b';
const auth = (id) => ({ Authorization: `Bearer ${signAccessToken({ userId: id, secret: CONFIG.jwtAccessSecret, expiresIn: '15m' })}` });
const app = createApp(CONFIG);
const put = (owner, path, body) => request(app).put(`/api/${path}`).set(auth(owner)).send(body);

const log = (owner = A) => Change.find({ ownerId: owner }).sort({ rev: 1 }).lean();
const counter = async (owner = A) => (await ChangeCounter.findById(owner).lean())?.rev ?? 0;
const epochOf = async (owner = A) => (await ChangeCounter.findById(owner).lean())?.epoch ?? null;
const snapshot = async () => ({
  counter: await counter(),
  log: (await log()).length,
  products: await Product.countDocuments(),
  units: await Unit.countDocuments(),
  events: await StockEvent.countDocuments()
});

const stockBody = (id, over = {}) => ({
  id, productId: 'p1', type: 'ADD', quantity: 5, expectedCurrentQuantity: 0, costPerUnit: null,
  purchaseDate: '2026-12-13', recordedAt: '2026-12-13T10:00:00.000Z', comment: null, reversalOf: null, reversedBy: null, ...over
});
const reversalBody = (id, of, quantity) => {
  const { costPerUnit, purchaseDate, ...rest } = stockBody(id, { type: 'REMOVE', quantity, expectedCurrentQuantity: quantity, reversalOf: of });
  return rest;
};

describe('change log', () => {
  before(connectTestDb);
  after(disconnectTestDb);
  beforeEach(async () => {
    await clearTestDb();
    await put(A, 'products/p1', { name: 'Biscuit' }); // rev 1
  });

  describe('what each write path logs', () => {
    test('a new product: one entry, the full document', async () => {
      const [entry] = await log();
      assert.equal(entry.rev, 1);
      assert.equal(entry.docs.length, 1);
      assert.equal(entry.docs[0].kind, 'products');
      assert.equal(entry.docs[0].docId, 'p1');
      assert.equal(entry.docs[0].doc.name, 'Biscuit');
      assert.deepEqual(entry.docs[0].doc.fieldTimestamps, {}); // empty objects are kept
      assert.equal(entry.docs[0].doc.quantity, 0);
    });

    test('a stock ADD: the event and the product with its new quantity', async () => {
      await put(A, 'stock-events/e1', stockBody('e1'));
      const entry = (await log()).at(-1);
      assert.equal(entry.rev, 2);
      assert.deepEqual(entry.docs.map((d) => [d.kind, d.docId]), [['stockEvents', 'e1'], ['products', 'p1']]);
      assert.equal(entry.docs[1].doc.quantity, 5);
      assert.equal(entry.docs[0].doc.appliedQuantity, 5);
    });

    test('a reversal: three documents, the original showing reversedBy', async () => {
      await put(A, 'stock-events/e1', stockBody('e1'));
      await put(A, 'stock-events/r1', reversalBody('r1', 'e1', 5));
      const entry = (await log()).at(-1);
      assert.equal(entry.docs.length, 3);
      assert.deepEqual(entry.docs.map((d) => d.docId), ['r1', 'p1', 'e1']);
      assert.equal(entry.docs[2].doc.reversedBy, 'r1');
      assert.equal(entry.docs[1].doc.quantity, 0);
    });

    test('a change event', async () => {
      const res = await put(A, 'product-change-events/c1', {
        productId: 'p1', field: 'name', oldValue: 'a', newValue: 'b', timestamp: '2026-12-13T10:00:00.000Z'
      });
      assert.equal(res.status, 200);
      const entry = (await log()).at(-1);
      assert.deepEqual(entry.docs.map((d) => [d.kind, d.docId]), [['productChangeEvents', 'c1']]);
      assert.equal(entry.docs[0].doc.accepted, undefined); // computed at read time, never stored
    });

    for (const [route, kind] of [['categories', 'categories'], ['locations', 'locations'], ['tags', 'tags'], ['units', 'units']]) {
      test(`${route}: a new record and a rename each log one entry`, async () => {
        await put(A, `${route}/x`, { name: 'One' });
        await put(A, `${route}/x`, { name: 'Two' });
        const entries = (await log()).slice(1);
        assert.equal(entries.length, 2);
        assert.deepEqual(entries.map((e) => [e.docs[0].kind, e.docs[0].doc.name]), [[kind, 'One'], [kind, 'Two']]);
      });
    }

    test('revisions run 1..n with no gaps, no-ops and rejections included', async () => {
      await put(A, 'units/u', { name: 'Kg' });
      await put(A, 'units/u', { name: 'Kg' }); // no-op
      await put(A, 'stock-events/e1', stockBody('e1'));
      await put(A, 'stock-events/e1', stockBody('e1')); // duplicate
      await put(A, 'stock-events/bad', stockBody('bad', { quantity: -1 })); // rejected
      await put(A, 'units/u', { name: 'Kilo' });
      assert.deepEqual((await log()).map((e) => e.rev), [1, 2, 3, 4]);
      assert.equal(await counter(), 4);
    });
  });

  describe('what must not create a revision', () => {
    const unchanged = async (label, send, expectedStatus = 200) => {
      const before = await snapshot();
      const res = await send();
      assert.equal(res.status, expectedStatus, `${label}: ${JSON.stringify(res.body)}`);
      assert.deepEqual(await snapshot(), before, label);
    };

    test('a duplicate stock event', async () => {
      await put(A, 'stock-events/e1', stockBody('e1'));
      await unchanged('duplicate stock event', () => put(A, 'stock-events/e1', stockBody('e1')));
    });

    test('a duplicate change event', async () => {
      const body = { productId: 'p1', field: 'name', oldValue: 'a', newValue: 'b', timestamp: '2026-12-13T10:00:00.000Z' };
      await put(A, 'product-change-events/c1', body);
      await unchanged('duplicate change event', () => put(A, 'product-change-events/c1', body));
    });

    test('a seed upload for an id that already exists', async () => {
      await put(A, 'units/u', { name: 'Kg', isDefault: true, seed: true });
      await put(A, 'units/u', { name: 'Kilo', isDefault: true });
      await unchanged('existing seed', () => put(A, 'units/u', { name: 'Kg', isDefault: true, seed: true }));
    });

    test('an upsert that changes nothing, and the stored updatedAt is not bumped', async () => {
      await put(A, 'units/u', { name: 'Kg' });
      const before = await Unit.findById('u').lean();
      await unchanged('same classification', () => put(A, 'units/u', { name: 'Kg' }));
      assert.equal((await Unit.findById('u').lean()).updatedAt.getTime(), before.updatedAt.getTime());

      const p = await Product.findById('p1').lean();
      await unchanged('same product', () => put(A, 'products/p1', { name: 'Biscuit' }));
      assert.equal((await Product.findById('p1').lean()).updatedAt.getTime(), p.updatedAt.getTime());
    });

    test('rejected requests: validation, missing product, quantity conflict, foreign owner', async () => {
      await unchanged('validation', () => put(A, 'units/u', { name: '' }), 400);
      await unchanged('missing product', () => put(A, 'stock-events/e9', stockBody('e9', { productId: 'nope' })), 404);
      await unchanged('quantity conflict', () => put(A, 'stock-events/e8', stockBody('e8', { type: 'REMOVE', quantity: 3, expectedCurrentQuantity: 5, purchaseDate: undefined, costPerUnit: undefined })), 409);
      await unchanged('foreign id', () => put(B, 'products/p1', { name: 'Mine' }), 409);
    });

    test('a product upsert whose LWW mutation loses changes nothing', async () => {
      const win = { sellingPrice: 10, fieldMutations: { sellingPrice: { timestamp: '2026-12-13T10:00:02.000Z', eventId: 'w' } } };
      const lose = { sellingPrice: 5, fieldMutations: { sellingPrice: { timestamp: '2026-12-13T10:00:01.000Z', eventId: 'l' } } };
      await put(A, 'products/p1', win);
      await unchanged('losing mutation', () => put(A, 'products/p1', lose));
      assert.equal((await Product.findById('p1').lean()).sellingPrice, 10);
    });
  });

  describe('atomicity', () => {
    test('a failure after the writes leaves the counter, documents and log as they were', async () => {
      const before = await snapshot();
      await assert.rejects(
        runLoggedWrite(A, async (session) => {
          await Unit.create([{ _id: 'u', ownerId: A, name: 'Kg', updatedAt: new Date() }], { session });
          throw new Error('boom');
        }),
        /boom/
      );
      assert.deepEqual(await snapshot(), before);
    });

    test('a failed log append undoes the document write and the counter', async () => {
      await Change.collection.insertOne({ ownerId: A, rev: 2, docs: [] }); // makes the next append collide
      const before = await snapshot();
      const res = await put(A, 'units/u', { name: 'Kg' });
      assert.notEqual(res.status, 200);
      assert.deepEqual(await snapshot(), before);
      assert.equal(await Unit.countDocuments(), 0);
    });

    test('a failed commit leaves no log entry, counter change or document behind', async (t) => {
      const real = mongoose.startSession.bind(mongoose);
      t.mock.method(mongoose, 'startSession', async (...args) => {
        const session = await real(...args);
        session.commitTransaction = async () => { throw new Error('commit refused'); };
        return session;
      });
      const before = await snapshot();
      await assert.rejects(
        runLoggedWrite(A, async (session) => {
          await Unit.create([{ _id: 'u', ownerId: A, name: 'Kg', updatedAt: new Date() }], { session });
          return { result: 1, changed: [[Unit, 'u']] };
        }),
        /commit refused/
      );
      assert.deepEqual(await snapshot(), before);
    });

    test('a write may not name more than three documents', async () => {
      const before = await snapshot();
      const five = [[Unit, 'a'], [Unit, 'b'], [Unit, 'c'], [Unit, 'd']];
      await assert.rejects(runLoggedWrite(A, async () => ({ result: 1, changed: five })), /at most 3/);
      assert.deepEqual(await snapshot(), before);
    });
  });

  describe('retries', () => {
    // Another transaction holds the owner's counter, so every attempt conflicts.
    async function holdCounter() {
      const session = await mongoose.startSession();
      session.startTransaction();
      await ChangeCounter.findOneAndUpdate({ _id: A }, { $inc: { rev: 1 } }, { session });
      return { release: async () => { await session.abortTransaction(); await session.endSession(); } };
    }

    test('gives up after the attempts, returns 500 INTERNAL_ERROR, changes nothing', async (t) => {
      t.mock.method(console, 'error', () => {});
      const before = await snapshot();
      const lock = await holdCounter();
      try {
        const res = await put(A, 'units/u', { name: 'Kg' });
        assert.equal(res.status, 500);
        assert.equal(res.body.error.code, 'INTERNAL_ERROR');
      } finally {
        await lock.release();
      }
      assert.deepEqual(await snapshot(), before);
    });

    test('the attempts and the time are both limits', async (t) => {
      t.mock.method(console, 'error', () => {});
      const lock = await holdCounter();
      try {
        let attempts = 0;
        const work = async () => { attempts += 1; return { result: 1 }; };
        await assert.rejects(runLoggedWrite(A, work, { maxAttempts: 3, maxMs: 10_000 }), { code: 'INTERNAL_ERROR' });
        assert.equal(attempts, 0); // the counter is taken before the work runs, so it never ran
        const started = Date.now();
        await assert.rejects(runLoggedWrite(A, work, { maxAttempts: 1000, maxMs: 150 }), { code: 'INTERNAL_ERROR' });
        assert.ok(Date.now() - started < 1500);
      } finally {
        await lock.release();
      }
    });

    test('succeeds once the conflict clears, within the limits', async () => {
      const lock = await holdCounter();
      const pending = put(A, 'units/u', { name: 'Kg' });
      setTimeout(() => lock.release(), 30);
      assert.equal((await pending).status, 200);
      assert.equal((await log()).length, 2);
    });

    test('a commit with an unknown result is retried as a commit, never re-run', async (t) => {
      const real = mongoose.startSession.bind(mongoose);
      let failures = 1;
      let ran = 0;
      t.mock.method(mongoose, 'startSession', async (...args) => {
        const session = await real(...args);
        const commit = session.commitTransaction.bind(session);
        session.commitTransaction = async () => {
          await commit(); // it really commits...
          if (failures-- > 0) {
            const err = new Error('lost the reply');
            err.hasErrorLabel = (label) => label === 'UnknownTransactionCommitResult';
            throw err; // ...but the caller is told the result is unknown
          }
        };
        return session;
      });
      const result = await runLoggedWrite(A, async (session) => {
        ran += 1;
        await Unit.create([{ _id: 'u', ownerId: A, name: 'Kg', updatedAt: new Date() }], { session });
        return { result: 'ok', changed: [[Unit, 'u']] };
      });
      assert.equal(result, 'ok');
      assert.equal(ran, 1);
      assert.equal((await log()).length, 2);
      assert.equal(await Unit.countDocuments(), 1);
    });

    test('an unknown commit result that never resolves is all-or-nothing and reported as 500', async (t) => {
      t.mock.method(console, 'error', () => {});
      const real = mongoose.startSession.bind(mongoose);
      t.mock.method(mongoose, 'startSession', async (...args) => {
        const session = await real(...args);
        const commit = session.commitTransaction.bind(session);
        session.commitTransaction = async () => {
          await commit();
          const err = new Error('lost the reply');
          err.hasErrorLabel = (label) => label === 'UnknownTransactionCommitResult';
          throw err;
        };
        return session;
      });
      await assert.rejects(
        runLoggedWrite(A, async (session) => {
          await Unit.create([{ _id: 'u', ownerId: A, name: 'Kg', updatedAt: new Date() }], { session });
          return { result: 1, changed: [[Unit, 'u']] };
        }, { maxAttempts: 3 }),
        { code: 'INTERNAL_ERROR' }
      );
      // The commit did happen: counter, document and entry are all there, or none would be.
      assert.deepEqual([await counter(), await Unit.countDocuments(), (await log()).length], [2, 1, 2]);
    });
  });

  describe('GET /api/changes', () => {
    const get = (owner, query = '') => request(app).get(`/api/changes${query}`).set(auth(owner));

    async function writeUnits(n, owner = A) {
      for (let i = 0; i < n; i++) await put(owner, `units/u${i}`, { name: `U${i}` });
    }

    test('requires authentication', async () => {
      assert.equal((await request(app).get('/api/changes?since=0')).status, 401);
    });

    test('entries come back in ascending revision order with head and nextSince', async () => {
      await writeUnits(3);
      const res = await get(A, '?since=0');
      assert.equal(res.status, 200);
      assert.deepEqual(res.body.entries.map((e) => e.rev), [1, 2, 3, 4]);
      assert.equal(res.body.head, 4);
      assert.equal(res.body.nextSince, 4);
      assert.equal(res.body.hasMore, false);
      assert.equal(res.body.entries[0].docs[0].kind, 'products');
      assert.equal(res.body.entries[0]._id, undefined);
    });

    test('since is exclusive and until is inclusive', async () => {
      await writeUnits(4);
      const res = await get(A, '?since=1&until=3');
      assert.deepEqual(res.body.entries.map((e) => e.rev), [2, 3]);
      assert.equal(res.body.head, 3);
      assert.equal(res.body.hasMore, false);
    });

    test('pages share one head, never split an entry, and end at head', async () => {
      await writeUnits(6); // revs 1..7
      const first = await get(A, '?since=0&limit=3');
      assert.deepEqual(first.body.entries.map((e) => e.rev), [1, 2, 3]);
      assert.equal(first.body.hasMore, true);
      assert.equal(first.body.nextSince, 3);
      const head = first.body.head;

      await put(A, 'units/late', { name: 'Late' }); // arrives during the pull: rev 8

      const second = await get(A, `?since=${first.body.nextSince}&until=${head}&limit=3`);
      assert.deepEqual(second.body.entries.map((e) => e.rev), [4, 5, 6]);
      const third = await get(A, `?since=${second.body.nextSince}&until=${head}&limit=3`);
      assert.deepEqual(third.body.entries.map((e) => e.rev), [7]);
      assert.equal(third.body.hasMore, false);
      assert.equal(third.body.nextSince, head);
      assert.equal(third.body.head, head);

      const next = await get(A, `?since=${head}`); // the next pull picks up the late write
      assert.deepEqual(next.body.entries.map((e) => e.rev), [8]);
    });

    test('nothing new is an empty page that ends at head', async () => {
      const res = await get(A, '?since=1');
      assert.deepEqual(res.body, { entries: [], nextSince: 1, head: 1, hasMore: false, epoch: await epochOf(A) });
      const empty = await get(B, '?since=0');
      assert.deepEqual(empty.body, { entries: [], nextSince: 0, head: 0, hasMore: false, epoch: null });
    });

    test('limit is capped at 500 whatever is asked', async () => {
      const docs = Array.from({ length: 501 }, (_, i) => ({ ownerId: A, rev: i + 2, docs: [] }));
      await Change.collection.insertMany(docs);
      await ChangeCounter.updateOne({ _id: A }, { $set: { rev: 502 } });
      const res = await get(A, '?since=0&limit=100000');
      assert.equal(res.body.entries.length, 500);
      assert.equal(res.body.hasMore, true);
      assert.equal(res.body.nextSince, 500);
    });

    test('a page stops before 1 MB but always holds at least one whole entry', async () => {
      const big = 'x'.repeat(400_000);
      await Change.collection.insertMany([2, 3, 4].map((rev) => ({ ownerId: A, rev, docs: [{ kind: 'products', docId: `b${rev}`, doc: { pad: big } }] })));
      await ChangeCounter.updateOne({ _id: A }, { $set: { rev: 4 } });
      const page = await get(A, '?since=1');
      assert.deepEqual(page.body.entries.map((e) => e.rev), [2, 3]);
      assert.equal(page.body.hasMore, true);
      assert.equal(page.body.nextSince, 3);
      assert.equal(page.body.entries[0].docs[0].doc.pad.length, 400_000);

      await Change.collection.deleteMany({ rev: { $gt: 1 } });
      await Change.collection.insertOne({ ownerId: A, rev: 2, docs: [{ kind: 'products', docId: 'huge', doc: { pad: 'y'.repeat(1_500_000) } }] });
      await ChangeCounter.updateOne({ _id: A }, { $set: { rev: 2 } });
      const one = await get(A, '?since=1');
      assert.equal(one.body.entries.length, 1);
      assert.equal(one.body.entries[0].docs[0].doc.pad.length, 1_500_000);
    });

    test('an owner sees only their own log, and a client-supplied owner is ignored', async () => {
      await writeUnits(2, B);
      const own = await get(A, `?since=0&ownerId=${B}`);
      assert.deepEqual(own.body.entries.map((e) => e.rev), [1]);
      assert.equal(own.body.head, 1);
      const theirs = await get(B, '?since=0');
      assert.deepEqual(theirs.body.entries.map((e) => e.rev), [1, 2]); // revisions are per owner
      assert.ok(theirs.body.entries.every((e) => e.docs.every((d) => d.doc.ownerId === B)));
    });

    test('rejects bad parameters', async () => {
      await writeUnits(1);
      for (const query of ['', '?since=-1', '?since=abc', '?since=1.5', '?since=0&limit=0', '?since=0&limit=x', '?since=3&until=2', '?since[]=0', '?since=0&until=']) {
        const res = await get(A, query);
        assert.equal(res.status, 400, query);
        assert.equal(res.body.error.code, 'VALIDATION_ERROR', query);
      }
    });

    test('malformed or self-contradicting requests are 400 even when they also point beyond the log', async () => {
      await writeUnits(1); // head is 2
      for (const query of ['?since=9&until=5', '?since=abc&until=99', '?since=0&until=x', '?since=99&until=98', '?since=9&limit=0']) {
        const res = await get(A, query);
        assert.equal(res.status, 400, query);
        assert.equal(res.body.error.code, 'VALIDATION_ERROR', query);
      }
    });

    test('a cursor or an upper bound beyond the log is 409 CONFLICT, never 400', async () => {
      await writeUnits(1); // head is 2
      for (const query of ['?since=3', '?since=9', '?since=0&until=3', '?since=0&until=99', '?since=2&until=3']) {
        const res = await get(A, query);
        assert.equal(res.status, 409, query);
        assert.equal(res.body.error.code, 'CONFLICT', query);
      }
      assert.equal((await get(B, '?since=1')).status, 409); // no log at all: any cursor above 0 is ahead of it
    });

    test('a cursor exactly at the head is fine, and so is since=until', async () => {
      await writeUnits(1);
      assert.equal((await get(A, '?since=2')).status, 200);
      assert.equal((await get(A, '?since=2&until=2')).status, 200);
      assert.equal((await get(B, '?since=0')).status, 200);
    });
  });

  describe('log epoch', () => {
    const get = (owner, query = '?since=0') => request(app).get(`/api/changes${query}`).set(auth(owner));
    beforeEach(clearTestDb); // the suite seeds owner A's log; these tests start from no log at all

    test('the first logged write gives the counter an epoch, and every page returns it', async () => {
      assert.equal((await get(A)).body.epoch, null); // nothing committed yet: no counter, no epoch
      await put(A, 'units/u1', { name: 'Kg' });
      const epoch = await epochOf();
      assert.match(epoch, /^[0-9a-f-]{36}$/);
      const first = await get(A, '?since=0&limit=1');
      assert.equal(first.body.epoch, epoch);
      assert.equal((await get(A, '?since=1')).body.epoch, epoch);
    });

    test('later writes never change it', async () => {
      await put(A, 'units/u1', { name: 'Kg' });
      const epoch = await epochOf();
      for (let i = 2; i < 6; i++) await put(A, `units/u${i}`, { name: `U${i}` });
      assert.equal(await counter(), 5);
      assert.equal(await epochOf(), epoch);
      assert.equal((await get(A)).body.epoch, epoch);
    });

    test('each owner has its own', async () => {
      await put(A, 'units/u1', { name: 'Kg' });
      await put(B, 'units/u1', { name: 'Kg' });
      assert.notEqual(await epochOf(A), await epochOf(B));
    });

    test('first-ever writes that race create one counter with one epoch', async () => {
      const results = await Promise.all([1, 2, 3, 4, 5].map((i) => put(A, `units/r${i}`, { name: `R${i}` })));
      assert.ok(results.every((r) => r.status === 200 || r.status === 201), JSON.stringify(results.map((r) => r.status)));
      assert.equal(await counter(), 5);
      assert.equal(await ChangeCounter.countDocuments({ _id: A }), 1);
      assert.equal((await get(A)).body.epoch, await epochOf());
    });

    test('a first write that is rejected leaves no counter, so no epoch exists yet', async () => {
      const res = await put(A, 'stock-events/e1', stockBody('e1')); // its product does not exist
      assert.equal(res.status, 404);
      assert.equal(await ChangeCounter.countDocuments({ _id: A }), 0);
      assert.equal((await get(A)).body.epoch, null);
    });

    test('a counter that predates epochs is refused with 500 until it is stamped, and a write stamps it', async (t) => {
      t.mock.method(console, 'error', () => {});
      const now = new Date();
      await Unit.collection.insertOne({ _id: 'old', ownerId: A, name: 'Old', archived: false, isDefault: false, updatedAt: now });
      await ChangeCounter.collection.insertOne({ _id: A, rev: 1 }); // the shape slice 3 wrote
      const refused = await get(A);
      assert.equal(refused.status, 500);
      assert.equal(refused.body.error.code, 'INTERNAL_ERROR');
      assert.equal((await get(A, '?since=9')).status, 409); // an impossible cursor is still reported as such
      await put(A, 'units/new', { name: 'New' });
      assert.equal(await counter(), 2); // the revision continued, it did not restart
      const ok = await get(A);
      assert.equal(ok.status, 200);
      assert.equal(ok.body.epoch, await epochOf());
      assert.ok(ok.body.epoch);
    });

    test('a replaced log is visible to a client: the counter is gone (409) or the epoch differs', async () => {
      await put(A, 'units/u1', { name: 'Kg' });
      await put(A, 'units/u2', { name: 'L' }); // head 3
      const before = (await get(A)).body.epoch;
      // replaced by a log that has grown past the old cursor: only the epoch can tell
      await ChangeCounter.collection.deleteMany({});
      await Change.collection.deleteMany({});
      for (let i = 0; i < 4; i++) await put(A, `units/n${i}`, { name: `N${i}` });
      const after = await get(A, '?since=3');
      assert.equal(after.status, 200); // the cursor looks valid...
      assert.notEqual(after.body.epoch, before); // ...and the epoch is what exposes the replacement
      // replaced by a shorter log: 409
      await ChangeCounter.collection.deleteMany({});
      await Change.collection.deleteMany({});
      await put(A, 'units/z', { name: 'Z' });
      assert.equal((await get(A, '?since=3')).status, 409);
    });
  });

  describe('size of one entry', () => {
    // The 100 kB request limit bounds each REQUEST, not the stored document: separate requests
    // can each fill a different field. This builds the largest product the API allows.
    test('the largest product and reversal entry stay far below the 4.5 MB response limit', async () => {
      const chunk = (c) => c.repeat(46_000); // a value plus an eventId must fit one 100 kB request
      const at = (n) => `2026-12-13T10:00:0${n}.000Z`;
      const fm = (field, n) => ({ [field]: { timestamp: at(n), eventId: chunk('e') } });
      const send = async (body) => assert.equal((await put(A, 'products/p1', body)).status, 200);
      await send({ name: chunk('n'), fieldMutations: fm('name', 1) });
      await send({ categoryId: chunk('c'), fieldMutations: fm('category', 2) });
      await send({ locationIds: [chunk('l')], fieldMutations: fm('location', 3) });
      await send({ tagIds: [chunk('t')], fieldMutations: fm('tags', 4) });
      await send({ archived: true, fieldMutations: fm('archived', 5) });
      await send({ sellingPrice: 1, fieldMutations: fm('sellingPrice', 6) });
      await send({ notes: chunk('o'), photoRef: chunk('p') });
      await send({ unitId: chunk('u'), latestPurchaseDate: chunk('d') });
      assert.equal((await put(A, 'stock-events/e1', stockBody('e1', { comment: 'm'.repeat(90_000) }))).status, 200);
      assert.equal((await put(A, 'stock-events/r1', { ...reversalBody('r1', 'e1', 5), comment: 'r'.repeat(90_000) })).status, 200);
      const entry = (await log()).at(-1);
      assert.equal(entry.docs.length, 3);
      const bytes = Buffer.byteLength(JSON.stringify(entry));
      console.log(`# largest entry: ${(bytes / 1e6).toFixed(2)} MB`);
      assert.ok(bytes < 4_000_000, `entry is ${bytes} bytes`);
    });
  });

  describe('every write path is logged', () => {
    const WRITING_ROUTES = [
      'PUT /api/categories/:id', 'PUT /api/locations/:id', 'PUT /api/tags/:id', 'PUT /api/units/:id',
      'PUT /api/products/:id', 'PUT /api/stock-events/:id', 'PUT /api/product-change-events/:id'
    ];
    const routesOf = (router, prefix = '') =>
      router.stack.flatMap((layer) => {
        if (layer.route) return Object.keys(layer.route.methods).map((m) => `${m.toUpperCase()} ${prefix}${layer.route.path}`);
        if (layer.name === 'router') {
          const mount = layer.regexp.source.replace('^\\', '').replace('\\/?(?=\\/|$)', '').replace(/\\\//g, '/');
          return routesOf(layer.handle, prefix + mount);
        }
        return [];
      });

    test('the API has exactly the known writing routes (a new one fails here until it logs)', () => {
      const writing = routesOf(app._router).filter((r) => !r.startsWith('GET ') && !r.startsWith('OPTIONS ') && !r.includes('/api/auth'));
      assert.deepEqual(writing.sort(), [...WRITING_ROUTES].sort());
    });

    test('services that write synced models do it only through runLoggedWrite', () => {
      const dir = new URL('../src/services/', import.meta.url);
      const MUTATORS = /\.(create|insertMany|insertOne|updateOne|updateMany|findOneAndUpdate|findByIdAndUpdate|findOneAndReplace|replaceOne|bulkWrite|deleteOne|deleteMany|findOneAndDelete|save)\(/;
      const exempt = new Set(['authService.js', 'loggedWrite.js']);
      for (const file of readdirSync(dir).filter((f) => f.endsWith('.js') && !exempt.has(f))) {
        const source = readFileSync(new URL(file, dir), 'utf8');
        if (MUTATORS.test(source)) {
          assert.match(source, /runLoggedWrite\(/, `${file} writes but does not use runLoggedWrite`);
        }
      }
    });
  });

  describe('backfill', () => {
    let backfillChanges;
    let backfillDocument;
    before(async () => ({ backfillChanges, backfillDocument } = await import('../src/scripts/backfillChanges.js')));

    const legacy = async () => {
      const now = new Date();
      await Product.collection.insertMany([
        { _id: 'old-p', ownerId: A, name: 'Old', quantity: 3, archived: false, fieldTimestamps: {}, createdAt: now, updatedAt: now },
        { _id: 'old-p2', ownerId: B, name: 'Theirs', quantity: 0, archived: false, fieldTimestamps: {}, createdAt: now, updatedAt: now }
      ]);
      await Unit.collection.insertOne({ _id: 'shared-id', ownerId: A, name: 'Kg', archived: false, isDefault: false, updatedAt: now });
      await mongoose.connection.db.collection('categories').insertOne({ _id: 'shared-id', ownerId: A, name: 'Cat', archived: false, isDefault: false, updatedAt: now });
    };

    test('logs every unlogged document once, per owner, and a second run skips them all', async () => {
      await legacy();
      const first = await backfillChanges();
      assert.deepEqual(first, { appended: 4, skipped: 1, failed: 0 }); // p1 was logged by a live write: skipped
      assert.equal(await counter(A), 1 + 3);
      assert.equal(await counter(B), 1);
      assert.deepEqual(await backfillChanges(), { appended: 0, skipped: 5, failed: 0 });
    });

    test('the same id in two collections is two documents, not one', async () => {
      await legacy();
      await backfillChanges();
      const kinds = (await log()).flatMap((e) => e.docs).filter((d) => d.docId === 'shared-id').map((d) => d.kind).sort();
      assert.deepEqual(kinds, ['categories', 'units']);
    });

    test('a document logged by a live write is skipped and keeps its newer entry', async () => {
      const before = await log();
      assert.equal(await backfillDocument(Product, A, 'p1'), false);
      assert.deepEqual(await log(), before);
      assert.equal(await counter(), 1);
    });

    // The failure seen in the stress harness, made exact: another transaction holds the owner's
    // counter for the whole run, so the backfill gives up on every document. That is reported,
    // changes nothing, and is never mistaken for "already logged"; a later run completes it.
    test('a document the backfill gives up on is reported, left alone, and completed by the next run', async (t) => {
      t.mock.method(console, 'error', () => {});
      await legacy();
      const before = await log();
      const holder = await mongoose.startSession();
      holder.startTransaction();
      await ChangeCounter.findOneAndUpdate({ _id: A }, { $inc: { rev: 1 } }, { session: holder });

      const reported = [];
      let totals;
      try {
        totals = await backfillChanges([Product], { only: A, onFailure: (kind, id) => reported.push([kind, id]) });
      } finally {
        await holder.abortTransaction();
        await holder.endSession();
      }
      assert.deepEqual(totals, { appended: 0, skipped: 1, failed: 1 }); // p1 was already logged
      assert.deepEqual(reported, [['products', 'old-p']]);
      assert.deepEqual(await log(), before); // nothing half-written
      assert.equal(await counter(), 1);

      assert.deepEqual(await backfillChanges([Product], { only: A }), { appended: 1, skipped: 1, failed: 0 });
      const latest = (await log()).at(-1).docs[0];
      assert.equal(latest.docId, 'old-p');
      assert.equal(latest.doc.name, 'Old');
    });

    test('a skip consumes no revision, so head stays reachable', async () => {
      await legacy();
      await backfillChanges();
      await backfillChanges();
      const entries = await log();
      assert.deepEqual(entries.map((e) => e.rev), entries.map((_, i) => i + 1));
      assert.equal(await counter(), entries.length);
    });

    test('the already-logged lookup is served by its index', async () => {
      const plan = await Change.find({ ownerId: A, docs: { $elemMatch: { kind: 'products', docId: 'p1' } } }).explain('queryPlanner');
      const stages = JSON.stringify(plan.queryPlanner.winningPlan);
      assert.match(stages, /IXSCAN/);
      assert.match(stages, /ownerId_1_docs\.kind_1_docs\.docId_1/);
      assert.doesNotMatch(stages, /COLLSCAN/);
    });

    // Both interleavings are driven by events (tests/helpers/orderedRace.js), not by timing.
    const legacyProduct = (id) => {
      const now = new Date();
      return Product.collection.insertOne({ _id: id, ownerId: A, name: 'Old', quantity: 0, archived: false, fieldTimestamps: {}, createdAt: now, updatedAt: now });
    };
    const notesLogged = async (id) => (await log()).flatMap((e) => e.docs.map((d) => ({ rev: e.rev, ...d }))).filter((d) => d.docId === id);

    test('a rerun after a partial run completes exactly the rest: one entry per document, no gaps', async () => {
      const now = new Date();
      await Product.collection.insertMany(Array.from({ length: 6 }, (_, i) => ({ _id: `bulk${i}`, ownerId: A, name: `B${i}`, quantity: 0, archived: false, fieldTimestamps: {}, createdAt: now, updatedAt: now })));
      for (const i of [0, 1, 2]) assert.equal(await backfillDocument(Product, A, `bulk${i}`), true); // the run "stops" here
      assert.deepEqual(await backfillChanges([Product], { only: A }), { appended: 3, skipped: 4, failed: 0 }); // 3 new + p1 + 3 done
      assert.deepEqual(await backfillChanges([Product], { only: A }), { appended: 0, skipped: 7, failed: 0 });
      const perDoc = {};
      for (const entry of await log()) for (const d of entry.docs) perDoc[d.docId] = (perDoc[d.docId] ?? 0) + 1;
      assert.deepEqual(Object.values(perDoc), Object.values(perDoc).map(() => 1));
      const revs = (await log()).map((e) => e.rev);
      assert.deepEqual(revs, revs.map((_, i) => i + 1));
    });

    test('two backfills reaching the same document at once append one entry between them', async (t) => {
      await legacyProduct('twice');
      const { firstResult, secondResult } = await orderedRace(t, {
        first: () => backfillDocument(Product, A, 'twice'),
        second: () => backfillDocument(Product, A, 'twice')
      });
      assert.deepEqual([firstResult, secondResult], [true, false]);
      assert.equal((await notesLogged('twice')).length, 1);
    });

    test('backfill holds the counter first; a live write loses one conflict, then commits after it: the live value is the latest entry', async (t) => {
      await legacyProduct('race');
      const { firstResult } = await orderedRace(t, {
        first: () => backfillDocument(Product, A, 'race'),
        second: () => createProductService(Product).upsert(A, 'race', { notes: 'Live' })
      });
      assert.equal(firstResult, true);
      const entries = await notesLogged('race');
      assert.deepEqual(entries.map((e) => e.doc.notes ?? null), [null, 'Live']); // older state, then the live write
      assert.ok(entries[1].rev > entries[0].rev);
      assert.equal((await Product.findById('race').lean()).notes, 'Live');
    });

    test('a live write holds the counter first; the backfill loses one conflict, re-reads inside its new transaction, and skips', async (t) => {
      await legacyProduct('race2');
      const { secondResult } = await orderedRace(t, {
        first: () => createProductService(Product).upsert(A, 'race2', { notes: 'Live' }),
        second: () => backfillDocument(Product, A, 'race2')
      });
      assert.equal(secondResult, false);
      assert.deepEqual((await notesLogged('race2')).map((e) => e.doc.notes), ['Live']);
    });

    describe('stampMissingEpochs', () => {
      let stampMissingEpochs;
      before(async () => ({ stampMissingEpochs } = await import('../src/scripts/backfillChanges.js')));
      beforeEach(clearTestDb); // start from no counters at all
      const raw = () => ChangeCounter.collection.find({}).sort({ _id: 1 }).toArray();

      test('stamps counters with no epoch (missing or null), leaves existing epochs alone, takes no revision', async () => {
        await ChangeCounter.collection.insertMany([
          { _id: 'missing', rev: 4 },
          { _id: 'nulled', rev: 2, epoch: null },
          { _id: 'has', rev: 7, epoch: 'keep-me' }
        ]);
        assert.equal(await stampMissingEpochs(), 2);
        const [has, missing, nulled] = await raw();
        assert.equal(has.epoch, 'keep-me');
        assert.match(missing.epoch, /^[0-9a-f-]{36}$/);
        assert.match(nulled.epoch, /^[0-9a-f-]{36}$/);
        assert.notEqual(missing.epoch, nulled.epoch);
        assert.deepEqual([has.rev, missing.rev, nulled.rev], [7, 4, 2]);
        assert.equal(await Change.countDocuments(), 0);
      });

      test('a second run stamps nothing, and `only` limits it to one owner', async () => {
        await ChangeCounter.collection.insertMany([{ _id: 'a', rev: 1 }, { _id: 'b', rev: 1 }]);
        assert.equal(await stampMissingEpochs('a'), 1);
        assert.equal((await ChangeCounter.findById('b').lean()).epoch, undefined);
        assert.equal(await stampMissingEpochs(), 1);
        const epochs = (await raw()).map((c) => c.epoch);
        assert.equal(await stampMissingEpochs(), 0);
        assert.deepEqual((await raw()).map((c) => c.epoch), epochs);
      });

      test('a counter whose log is already complete is served once it is stamped', async () => {
        await put(A, 'units/u1', { name: 'Kg' });
        await ChangeCounter.collection.updateOne({ _id: A }, { $unset: { epoch: '' } }); // a slice 3 counter
        const get = () => request(app).get('/api/changes?since=0').set(auth(A));
        const refused = await (async () => { const orig = console.error; console.error = () => {}; try { return await get(); } finally { console.error = orig; } })();
        assert.equal(refused.status, 500);
        assert.equal(await stampMissingEpochs(), 1);
        const ok = await get();
        assert.equal(ok.status, 200);
        assert.equal(ok.body.epoch, await epochOf());
        assert.equal(await counter(), 1); // stamping took no revision
      });

      test('only the command stamps: backfillChanges() alone leaves a counter without an epoch', async () => {
        const { backfillChanges } = await import('../src/scripts/backfillChanges.js');
        await put(A, 'units/u1', { name: 'Kg' });
        await ChangeCounter.collection.updateOne({ _id: A }, { $unset: { epoch: '' } });
        assert.deepEqual(await backfillChanges(), { appended: 0, skipped: 1, failed: 0 });
        assert.equal((await ChangeCounter.collection.findOne({ _id: A })).epoch, undefined);
      });

      test('the command stamps first, takes no revision, and refuses to run without its confirmation flag', async () => {
        await put(A, 'units/u1', { name: 'Kg' });
        await ChangeCounter.collection.updateOne({ _id: A }, { $unset: { epoch: '' } });
        const env = { ...process.env, MONGODB_URI: new URL(mongoose.connection.getClient().s.url).toString() };
        const run = (args) => spawnSync(process.execPath, ['src/scripts/backfillChanges.js', ...args], { env, encoding: 'utf8', timeout: 60_000 });
        const refused = run([]);
        assert.equal(refused.status, 2);
        assert.equal((await ChangeCounter.collection.findOne({ _id: A })).epoch, undefined);
        const ran = run(['--all-writers-log-changes']);
        assert.equal(ran.status, 0, plain(ran.stdout + ran.stderr));
        assert.match(plain(ran.stdout), /epochs stamped: 1/); // plain(): the number is colour-coded when colour is on
        const counter = await ChangeCounter.collection.findOne({ _id: A });
        assert.match(counter.epoch, /^[0-9a-f-]{36}$/);
        assert.equal(counter.rev, 1);
        assert.match(plain(run(['--all-writers-log-changes']).stdout), /epochs stamped: 0/); // a rerun stamps nothing
      });

      test('a live write and the stamp racing never leave two epochs: the first one set wins', async () => {
        await ChangeCounter.collection.insertOne({ _id: A, rev: 1 });
        await Promise.all([stampMissingEpochs(), put(A, 'units/u1', { name: 'Kg' })]);
        const epoch = await epochOf();
        assert.ok(epoch);
        await stampMissingEpochs();
        await put(A, 'units/u2', { name: 'L' });
        assert.equal(await epochOf(), epoch);
      });
    });
  });
});
