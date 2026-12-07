import { describe, it, expect, vi } from 'vitest';
import { createWebLocksRunExclusive, DRAIN_LOCK_NAME } from './drainLock.js';

describe('createWebLocksRunExclusive', () => {
  it('returns undefined where the Web Locks API is missing, so the drainer behaves as before', () => {
    vi.stubGlobal('navigator', {});

    try {
      expect(createWebLocksRunExclusive()).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }

    expect(createWebLocksRunExclusive({})).toBeUndefined();
    expect(createWebLocksRunExclusive({ request: 'nope' })).toBeUndefined();
  });

  it('runs the task inside the named lock and returns its result', async () => {
    const locks = { request: vi.fn((name, callback) => Promise.resolve(callback({ name }))) };
    const runExclusive = createWebLocksRunExclusive(locks);
    const task = vi.fn().mockResolvedValue({ processed: 2 });
    expect(await runExclusive(task)).toEqual({ processed: 2 });
    expect(locks.request).toHaveBeenCalledTimes(1);
    expect(locks.request.mock.calls[0][0]).toBe(DRAIN_LOCK_NAME);
    expect(task).toHaveBeenCalledTimes(1);
  });

  it('passes the task no arguments (the lock object is not its business) and propagates a rejection', async () => {
    const locks = { request: (name, callback) => Promise.resolve().then(() => callback({ name })) };
    const runExclusive = createWebLocksRunExclusive(locks);
    const task = vi.fn().mockRejectedValue(new Error('boom'));
    await expect(runExclusive(task)).rejects.toThrow('boom');
    expect(task).toHaveBeenCalledWith();
  });
});
