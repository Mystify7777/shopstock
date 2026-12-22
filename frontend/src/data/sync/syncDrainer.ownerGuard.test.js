// #39 P2: the drainer re-checks that the session is still the right one before EVERY claim.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createDatabase } from '../db/schema.js';
import { createSyncQueueLifecycle } from './syncQueueLifecycle.js';
import { createSyncDrainer } from './syncDrainer.js';
import { SYNC_OUTCOME } from './syncEntryExecutor.js';

describe('syncDrainer owner guard', () => {
  let db;
  let lifecycle;
  beforeEach(() => {
    db = createDatabase();
    lifecycle = createSyncQueueLifecycle(db);
  });
  afterEach(async () => {
    if (db.isOpen()) db.close();
    await db.delete();
  });

  const add = (n) =>
    db.syncQueue.add({
      entityType: 'category', operation: 'upsert', entityId: `cat-${n}`, clientId: 'c',
      payload: { id: `cat-${n}`, name: `C${n}` }, attempts: 0, status: 'pending',
      createdAt: `2026-09-11T10:00:0${n}.000Z`, lastError: null
    });
  const executor = () => ({ executeSyncEntry: vi.fn(async () => ({ kind: SYNC_OUTCOME.SUCCESS })) });
  const statuses = async () => (await db.syncQueue.orderBy('localId').toArray()).map((e) => e.status);

  it('stops before the next claim when the session stops being the right one mid-drain', async () => {
    await add(1); await add(2); await add(3);
    const exec = executor();
    const answers = [true, true, true, false]; // drain start, inside the turn, before claim 1 (ok), before claim 2 (refused)
    const isSignedIn = vi.fn(() => answers.shift() ?? false);
    const drainer = createSyncDrainer({ allowUnlocked: true, syncQueueLifecycle: lifecycle, syncEntryExecutor: exec, isSignedIn });
    const result = await drainer.drain();
    expect(result).toEqual({ processed: 1, failed: 0, stopped: true, reason: 'signedOut' });
    expect(exec.executeSyncEntry).toHaveBeenCalledTimes(1);
    expect(await statuses()).toEqual(['pending', 'pending']); // the first was sent and removed; the rest untouched, not failed
  });

  it('does not claim anything when the guard fails inside the turn, after the lock is granted', async () => {
    await add(1);
    const exec = executor();
    const states = [true, false]; // passes the early check, fails inside the lock
    const drainer = createSyncDrainer({
      syncQueueLifecycle: lifecycle, syncEntryExecutor: exec,
      isSignedIn: () => states.shift() ?? false,
      runExclusive: (task) => task()
    });
    const result = await drainer.drain();
    expect(result.stopped).toBe(true);
    expect(result.reason).toBe('signedOut');
    expect(exec.executeSyncEntry).not.toHaveBeenCalled();
    expect(await statuses()).toEqual(['pending']);
  });

  it('with the guard always true, drains everything as before', async () => {
    await add(1); await add(2);
    const exec = executor();
    const drainer = createSyncDrainer({ allowUnlocked: true, syncQueueLifecycle: lifecycle, syncEntryExecutor: exec, isSignedIn: () => true });
    expect(await drainer.drain()).toEqual({ processed: 2, failed: 0, stopped: false, reason: null });
    expect(await db.syncQueue.count()).toBe(0);
  });
});
