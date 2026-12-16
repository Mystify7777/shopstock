// The gate harness itself, run locally so its first real run is on Atlas, not on untested code.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, disconnectTestDb } from './helpers/testDb.js';
import { contention, exhaustion, backfillRace } from '../src/gate/atlasGate.js';

describe('atlas gate harness (local run)', () => {
  before(connectTestDb);
  after(disconnectTestDb);

  test('contention', async () => {
    const r = await contention({ writers: 5, total: 50 });
    console.log('# contention', JSON.stringify(r));
    assert.equal(r.failed, 0);
    assert.ok(r.consistent);
  });

  test('exhaustion leaves everything unchanged', async (t) => {
    t.mock.method(console, 'error', () => {});
    const r = await exhaustion();
    console.log('# exhaustion', JSON.stringify(r));
    assert.equal(r.code, 'INTERNAL_ERROR');
    assert.equal(r.unchanged, true);
  });

  test('backfill racing live writes leaves no stale latest entry', async () => {
    const r = await backfillRace({ documents: 60 });
    console.log('# backfill-race', JSON.stringify(r));
    assert.equal(r.stale, 0);
    assert.equal(r.unlogged, 0);
    assert.equal(r.gapFree, true);
  });
});
