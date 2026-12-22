// PR #72: sync FAILS CLOSED without Web Locks. A drain only ever runs while it holds the lock. If the
// lock cannot be held, nothing is claimed, recovered or sent, and the result says why.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createDatabase } from '../db/schema.js';
import { createSyncQueueLifecycle } from './syncQueueLifecycle.js';
import { createSyncDrainer } from './syncDrainer.js';
import { SYNC_OUTCOME } from './syncEntryExecutor.js';
import { createRequiredWebLocksRunExclusive, WebLocksUnavailableError } from './drainLock.js';
import { createFakeLocks } from '../../../tests/helpers/fakeLocks.js';

describe('syncDrainer without the lock', () => {
  let db;
  let lifecycle;
  let warn;
  beforeEach(() => {
    db = createDatabase();
    lifecycle = createSyncQueueLifecycle(db);
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(async () => {
    warn.mockRestore();
    if (db.isOpen()) db.close();
    await db.delete();
  });

  const add = (n, status = 'pending') =>
    db.syncQueue.add({
      entityType: 'category', operation: 'upsert', entityId: `cat-${n}`, clientId: 'c',
      payload: { id: `cat-${n}`, name: `C${n}` }, attempts: 0, status,
      createdAt: `2026-09-11T10:00:0${n}.000Z`, lastError: null
    });
  const rows = () => db.syncQueue.orderBy('localId').toArray();
  const executor = () => ({ executeSyncEntry: vi.fn(async () => ({ kind: SYNC_OUTCOME.SUCCESS, response: {} })) });
  const lockMessages = () => warn.mock.calls.filter((c) => /Web Locks|sync lock/.test(c[0]));

  async function seed() {
    await add(1);
    await add(2, 'processing'); // left half-sent by a tab that closed: a drain's recovery would reset it
    return rows();
  }

  it('no runner at all is unavailable, not "run without coordination"', async () => {
    const before = await seed();
    const exec = executor();
    const drainer = createSyncDrainer({ syncQueueLifecycle: lifecycle, syncEntryExecutor: exec });
    expect(await drainer.drain()).toEqual({ processed: 0, failed: 0, stopped: true, reason: 'lockUnavailable' });
    expect(exec.executeSyncEntry).not.toHaveBeenCalled();
    expect(await rows()).toEqual(before);
  });

  it('a runner that reports no Web Locks is unavailable; the warning is actionable and said once', async () => {
    const before = await seed();
    const exec = executor();
    const drainer = createSyncDrainer({
      syncQueueLifecycle: lifecycle, syncEntryExecutor: exec,
      runExclusive: createRequiredWebLocksRunExclusive(() => null, 'owner-a')
    });
    for (let i = 0; i < 3; i++) {
      expect(await drainer.drain()).toEqual({ processed: 0, failed: 0, stopped: true, reason: 'lockUnavailable' });
    }
    expect(exec.executeSyncEntry).not.toHaveBeenCalled();
    expect(await rows()).toEqual(before);
    expect(lockMessages()).toHaveLength(1);
    expect(lockMessages()[0][0]).toMatch(/does not support Web Locks/);
    expect(lockMessages()[0][0]).toMatch(/saved on this device/);
  });

  it('a rejected lock request is lockFailed: nothing touched, the error is logged every time', async () => {
    const before = await seed();
    const exec = executor();
    const locks = createFakeLocks();
    locks.failWith = new Error('SecurityError: not allowed');
    const drainer = createSyncDrainer({
      syncQueueLifecycle: lifecycle, syncEntryExecutor: exec,
      runExclusive: createRequiredWebLocksRunExclusive(() => locks, 'owner-a')
    });
    for (let i = 0; i < 2; i++) {
      expect(await drainer.drain()).toEqual({ processed: 0, failed: 0, stopped: true, reason: 'lockFailed' });
    }
    expect(exec.executeSyncEntry).not.toHaveBeenCalled();
    expect(await rows()).toEqual(before);
    const failures = warn.mock.calls.filter((c) => /sync lock could not be taken/.test(c[0]));
    expect(failures).toHaveLength(2);
    expect(failures[0][1]).toBe(locks.failWith);
  });

  it('a runner that throws synchronously is a lock failure too, not a crash', async () => {
    const before = await seed();
    const drainer = createSyncDrainer({
      syncQueueLifecycle: lifecycle, syncEntryExecutor: executor(),
      runExclusive: () => { throw new TypeError('request is not a function'); }
    });
    expect(await drainer.drain()).toMatchObject({ stopped: true, reason: 'lockFailed' });
    expect(await rows()).toEqual(before);
  });

  it('a runner that rejects with WebLocksUnavailableError is unavailable, not failed', async () => {
    const drainer = createSyncDrainer({
      syncQueueLifecycle: lifecycle, syncEntryExecutor: executor(),
      runExclusive: () => Promise.reject(new WebLocksUnavailableError())
    });
    expect(await drainer.drain()).toMatchObject({ reason: 'lockUnavailable' });
  });

  it('concurrent callers share the single result of a drain that could not get the lock', async () => {
    await seed();
    const drainer = createSyncDrainer({ syncQueueLifecycle: lifecycle, syncEntryExecutor: executor() });
    const [a, b] = await Promise.all([drainer.drain(), drainer.drain()]);
    expect(a).toBe(b);
    expect(a.reason).toBe('lockUnavailable');
  });

  it('signed out is reported as signedOut, before and without any lock warning', async () => {
    await seed();
    const drainer = createSyncDrainer({ syncQueueLifecycle: lifecycle, syncEntryExecutor: executor(), isSignedIn: () => false });
    expect(await drainer.drain()).toMatchObject({ reason: 'signedOut' });
    expect(lockMessages()).toEqual([]);
  });

  it('is not wedged: once the lock can be taken, the next drain runs and recovers the stale entry', async () => {
    await seed();
    const exec = executor();
    const locks = createFakeLocks();
    locks.failWith = new Error('transient');
    const drainer = createSyncDrainer({
      syncQueueLifecycle: lifecycle, syncEntryExecutor: exec,
      runExclusive: createRequiredWebLocksRunExclusive(() => locks, 'owner-a')
    });
    expect((await drainer.drain()).reason).toBe('lockFailed');
    locks.failWith = null;
    expect(await drainer.drain()).toMatchObject({ stopped: false, processed: 2 }); // the pending one and the recovered one
    expect(exec.executeSyncEntry).toHaveBeenCalledTimes(2);
  });

  it('refuses a runExclusive that is not a function, at construction', () => {
    expect(() => createSyncDrainer({ syncQueueLifecycle: lifecycle, syncEntryExecutor: executor(), runExclusive: 'yes' })).toThrow(TypeError);
  });
});

describe('the lock is released when the drain throws', () => {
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

  it('an unexpected error inside the drain rejects the drain, frees the lock, and is not mistaken for a lock failure', async () => {
    await db.syncQueue.add({
      entityType: 'category', operation: 'upsert', entityId: 'cat-1', clientId: 'c',
      payload: { id: 'cat-1', name: 'C1' }, attempts: 0, status: 'pending', createdAt: '2026-09-11T10:00:01.000Z', lastError: null
    });
    const locks = createFakeLocks();
    let first = true;
    const exec = {
      executeSyncEntry: vi.fn(async () => {
        if (first) { first = false; throw new Error('unexpected failure outside the documented outcomes'); }
        return { kind: SYNC_OUTCOME.SUCCESS, response: {} };
      })
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const drainer = createSyncDrainer({
      syncQueueLifecycle: lifecycle, syncEntryExecutor: exec,
      runExclusive: createRequiredWebLocksRunExclusive(() => locks, 'owner-a')
    });
    await expect(drainer.drain()).rejects.toThrow('unexpected failure');
    expect(locks.held.size).toBe(0); // released although the work threw
    expect(warn).not.toHaveBeenCalled(); // not reported as a lock problem
    expect(await drainer.drain()).toMatchObject({ stopped: false, processed: 1 }); // and the next drain can take it
    warn.mockRestore();
  });
});
