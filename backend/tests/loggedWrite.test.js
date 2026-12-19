// #39 slice 3: the retry behaviour of runLoggedWrite, with time and backoff injected so nothing
// here depends on a clock. Real transactions and real write conflicts (MongoDB replica set).

import { test, describe, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/testDb.js';
import { Change, ChangeCounter } from '../src/models/changeLogModel.js';
import { Unit } from '../src/models/classificationModel.js';
import {
  runLoggedWrite, resetModelsReadyForTests, backoffCeilingMs, backoffMs,
  BACKOFF_BASE_MS, MAX_ATTEMPTS, MAX_MS
} from '../src/services/loggedWrite.js';

const OWNER = 'owner-a';
const transient = (message = 'conflict') => {
  const err = new Error(message);
  err.hasErrorLabel = (label) => label === 'TransientTransactionError';
  return err;
};
const addUnit = (id, name = 'Kg') => async (session) => {
  await Unit.create([{ _id: id, ownerId: OWNER, name, updatedAt: new Date() }], { session });
  return { result: id, changed: [[Unit, id]] };
};

describe('runLoggedWrite retries', () => {
  before(connectTestDb);
  after(disconnectTestDb);
  beforeEach(async () => {
    await clearTestDb();
    await runLoggedWrite(OWNER, addUnit('warm')); // the counter exists, so conflicts are real write conflicts
  });

  // Another transaction holds the owner's counter until released.
  async function holdCounter() {
    const session = await mongoose.startSession();
    session.startTransaction();
    await ChangeCounter.findOneAndUpdate({ _id: OWNER }, { $inc: { rev: 1 } }, { session });
    let released = false;
    return {
      release: async () => {
        if (released) return;
        released = true;
        await session.abortTransaction();
        await session.endSession();
      }
    };
  }
  const countTakes = (t) => {
    const spy = t.mock.method(ChangeCounter, 'findOneAndUpdate');
    return () => spy.mock.callCount();
  };
  const state = async () => ({
    counter: (await ChangeCounter.findById(OWNER).lean()).rev,
    entries: await Change.countDocuments({ ownerId: OWNER }),
    units: await Unit.countDocuments()
  });

  describe('backoff', () => {
    test('is exponential with full jitter', () => {
      assert.deepEqual([1, 2, 3, 4].map(backoffCeilingMs), [20, 40, 80, 160]);
      assert.equal(backoffMs(3, () => 0), 0);
      assert.equal(backoffMs(3, () => 1), backoffCeilingMs(3));
      assert.equal(backoffMs(3, () => 0.5), backoffCeilingMs(3) / 2);
      assert.equal(backoffCeilingMs(1), BACKOFF_BASE_MS * 2);
    });

    test('the worst case of every pause together fits well inside the deadline', () => {
      const worst = Array.from({ length: MAX_ATTEMPTS - 1 }, (_, i) => backoffCeilingMs(i + 1)).reduce((a, b) => a + b, 0);
      assert.ok(worst < MAX_MS / 10, `${worst} ms of pauses against a ${MAX_MS} ms deadline`);
    });
  });

  describe('a persistent conflict', () => {
    test('uses exactly five attempts, waits the exponential ceilings, then gives up changing nothing', async (t) => {
      t.mock.method(console, 'error', () => {});
      t.mock.method(Math, 'random', () => 1); // the longest wait every time
      const takes = countTakes(t);
      const sleeps = [];
      let bodyRuns = 0;
      const before = await state();
      const lock = await holdCounter();
      try {
        await assert.rejects(
          runLoggedWrite(OWNER, async (s) => { bodyRuns += 1; return addUnit('x')(s); }, { sleep: async (ms) => { sleeps.push(ms); } }),
          { code: 'INTERNAL_ERROR' }
        );
      } finally {
        await lock.release();
      }
      assert.equal(takes() - 1, MAX_ATTEMPTS); // the holder's own take is the extra call
      assert.deepEqual(sleeps, [20, 40, 80, 160]); // no pause after the last attempt
      assert.equal(bodyRuns, 0); // the counter comes first, so the body never ran
      assert.deepEqual(await state(), before);
    });

    test('leaves no lock or open transaction behind: the next write succeeds first time', async (t) => {
      t.mock.method(console, 'error', () => {});
      const lock = await holdCounter();
      await assert.rejects(runLoggedWrite(OWNER, addUnit('x'), { sleep: async () => {} }), { code: 'INTERNAL_ERROR' });
      await lock.release();
      const takes = countTakes(t);
      await runLoggedWrite(OWNER, addUnit('y'));
      assert.equal(takes(), 1);
      assert.equal(await Unit.countDocuments(), 2); // warm + y
    });

    test('the conflict clears after the first attempt: second attempt succeeds', async (t) => {
      const takes = countTakes(t);
      const lock = await holdCounter();
      const sleeps = [];
      const result = await runLoggedWrite(OWNER, addUnit('x'), {
        sleep: async (ms) => { sleeps.push(ms); await lock.release(); }
      });
      assert.equal(result, 'x');
      assert.equal(takes() - 1, 2);
      assert.equal(sleeps.length, 1);
      const after = await state();
      assert.equal(after.counter, after.entries); // the aborted attempts consumed no revision
    });
  });

  describe('every transient error retries the whole callback in a new transaction', () => {
    test('aborts before each retry, re-reads, and consumes no revision for failed attempts', async () => {
      let attempt = 0;
      const seenUnits = [];
      const inTransactionAtWork = [];
      const inTransactionAtSleep = [];
      let session;
      const result = await runLoggedWrite(
        OWNER,
        async (s) => {
          session = s;
          attempt += 1;
          inTransactionAtWork.push(s.inTransaction());
          seenUnits.push(await Unit.countDocuments({}, { session: s })); // a fresh read every time
          if (attempt <= 2) throw transient();
          return addUnit('x')(s);
        },
        {
          sleep: async () => {
            inTransactionAtSleep.push(session.inTransaction());
            if (attempt === 1) await Unit.create({ _id: 'other', ownerId: OWNER, name: 'Other', updatedAt: new Date() }); // changes under it
          }
        }
      );
      assert.equal(result, 'x');
      assert.equal(attempt, 3);
      assert.deepEqual(inTransactionAtWork, [true, true, true]);
      assert.deepEqual(inTransactionAtSleep, [false, false]); // the failed transaction was aborted first
      assert.deepEqual(seenUnits, [1, 2, 2]); // attempt 2 and 3 saw the write made in between
      const after = await state();
      assert.equal(after.counter, after.entries);
    });

    test('a transient error at COMMIT re-runs the body, because the transaction was aborted', async (t) => {
      const real = mongoose.startSession.bind(mongoose);
      let commits = 0;
      t.mock.method(mongoose, 'startSession', async (...args) => {
        const session = await real(...args);
        const commit = session.commitTransaction.bind(session);
        session.commitTransaction = async () => {
          commits += 1;
          if (commits === 1) { await session.abortTransaction(); throw transient('aborted at commit'); }
          return commit();
        };
        return session;
      });
      let bodyRuns = 0;
      await runLoggedWrite(OWNER, async (s) => { bodyRuns += 1; return addUnit('x')(s); }, { sleep: async () => {} });
      assert.equal(bodyRuns, 2);
      const after = await state();
      assert.equal(after.units, 2);
      assert.equal(after.counter, after.entries);
    });

    test('anything else is not retried', async () => {
      let bodyRuns = 0;
      let slept = 0;
      await assert.rejects(
        runLoggedWrite(OWNER, async () => { bodyRuns += 1; throw new Error('not transient'); }, { sleep: async () => { slept += 1; } }),
        /not transient/
      );
      assert.equal(bodyRuns, 1);
      assert.equal(slept, 0);
    });
  });

  describe('the time limit', () => {
    test('stops the retries before the attempt limit when the deadline passes', async (t) => {
      t.mock.method(console, 'error', () => {});
      const takes = countTakes(t);
      let clock = 1_000_000;
      const lock = await holdCounter();
      try {
        await assert.rejects(
          runLoggedWrite(OWNER, addUnit('x'), { now: () => clock, sleep: async () => { clock += 3_000; } }),
          { code: 'INTERNAL_ERROR' }
        );
      } finally {
        await lock.release();
      }
      // Attempts start at +0, +3 s, +6 s, +9 s; the fifth would start at +12 s, past the 10 s limit.
      assert.equal(takes() - 1, 4);
    });

    test('is measured from when the writes start: a slow cold start does not use it up', async (t) => {
      let clock = 5_000;
      const realInit = Unit.init.bind(Unit);
      t.mock.method(Unit, 'init', async () => { clock += 60_000; return realInit(); }); // a minute of index building
      resetModelsReadyForTests();
      try {
        const result = await runLoggedWrite(OWNER, addUnit('x'), { now: () => clock, sleep: async () => {} });
        assert.equal(result, 'x');
      } finally {
        Unit.init.mock.restore();
        resetModelsReadyForTests();
      }
      assert.equal(await Unit.countDocuments(), 2);
    });
  });
});
