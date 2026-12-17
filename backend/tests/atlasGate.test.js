// The gate harness itself, run locally so its first real run is on Atlas, not on untested code.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, disconnectTestDb } from './helpers/testDb.js';
import { contention, exhaustion, backfillRace, backfillRaceOrdered } from '../src/gate/atlasGate.js';

describe('atlas gate harness (local run)', () => {
  before(connectTestDb);
  after(disconnectTestDb);

  test('contention', async () => {
    const r = await contention({ writers: 5, total: 50 });
    console.log('# contention', JSON.stringify(r));
    // How many writes give up depends on machine load (that is what the numbers are for), so it
    // is reported, not asserted. What must hold at any load is that each request either committed
    // completely or changed nothing.
    assert.ok(r.consistent);
    assert.ok(r.everyRequestCommittedOrChangedNothing);
    assert.ok(r.failed < r.total);
  });

  test('exhaustion leaves everything unchanged', async (t) => {
    t.mock.method(console, 'error', () => {});
    const r = await exhaustion();
    console.log('# exhaustion', JSON.stringify(r));
    assert.equal(r.code, 'INTERNAL_ERROR');
    assert.equal(r.unchanged, true);
  });

  // Fixed interleavings, no timing. Backfill first: its append is held after its read, a live write
  // starts and loses a conflict on the counter, then the backfill commits. Live first: the mirror image.
  test('backfill first, live write second: the live value is the latest entry', async () => {
    const r = await backfillRaceOrdered({ first: 'backfill' });
    console.log('# backfill-ordered', JSON.stringify(r));
    assert.equal(r.backfillAppended, true);
    assert.deepEqual(r.versions, [null, 'Live']); // the backfill's older state, then the live write
    assert.equal(r.stale, 0);
    assert.equal(r.unlogged, 0);
    assert.equal(r.gapFree, true);
  });

  test('live write first, backfill second: the backfill re-reads, sees it logged, and skips', async () => {
    const r = await backfillRaceOrdered({ first: 'live' });
    console.log('# live-ordered', JSON.stringify(r));
    assert.equal(r.backfillAppended, false);
    assert.deepEqual(r.versions, ['Live']);
    assert.equal(r.stale, 0);
    assert.equal(r.unlogged, 0);
    assert.equal(r.gapFree, true);
  });

  // Timing decides how many documents the backfill gives up on, so only the invariants are fixed.
  test('stress: no timing can produce a stale entry, a gap, or a wrongly skipped document', async (t) => {
    t.mock.method(console, 'error', () => {});
    const r = await backfillRace({ documents: 60 });
    console.log('# backfill-race', JSON.stringify(r));
    assert.equal(r.stale, 0);
    assert.equal(r.gapFree, true);
    assert.equal(r.wronglySkipped, 0); // every unlogged document was reported as failed
    assert.ok(r.unlogged <= r.givenUp);
    // The three numbers reconcile exactly: failed = givenUp = unlogged + rescued, and every rescued
    // document's first log entry is a live write.
    assert.equal(r.backfill.failed, r.givenUp);
    assert.equal(r.givenUp, r.unlogged + r.rescued);
    assert.equal(r.rescuedByLiveWrite, r.rescued);
    // With the live writer stopped, one more run completes the job.
    assert.equal(r.rerun.failed, 0);
    assert.deepEqual(r.finished, { stale: 0, unlogged: 0, gapFree: true });
  });
});
