// #39 P2: the drain lock is per owner.
import { describe, it, expect, vi } from 'vitest';
import {
  createWebLocksRunExclusive, createRequiredWebLocksRunExclusive, runWithLock, drainLockName, DRAIN_LOCK_NAME,
  LOCK_STOP_REASON, WebLocksUnavailableError
} from './drainLock.js';
import { createFakeLocks } from '../../../tests/helpers/fakeLocks.js';

// A minimal LockManager: one holder per name at a time, FIFO, as the real API guarantees.
function fakeLocks() {
  const tails = new Map();
  const granted = [];
  return {
    granted,
    request(name, callback) {
      granted.push(name);
      const previous = tails.get(name) ?? Promise.resolve();
      const run = previous.then(() => callback());
      tails.set(name, run.catch(() => {}));
      return run;
    }
  };
}
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};

describe('drainLockName', () => {
  it('is the old name with no owner, and distinct per owner', () => {
    expect(drainLockName()).toBe(DRAIN_LOCK_NAME);
    expect(drainLockName('a')).toBe(`${DRAIN_LOCK_NAME}:a`);
    expect(drainLockName('a')).not.toBe(drainLockName('b'));
  });
});

describe('createWebLocksRunExclusive with an owner', () => {
  it('is undefined without Web Locks, as before', () => {
    expect(createWebLocksRunExclusive({}, 'a')).toBeUndefined();
    expect(createWebLocksRunExclusive(null, 'a')).toBeUndefined();
  });

  it('requests the owner\'s lock name', async () => {
    const locks = fakeLocks();
    await createWebLocksRunExclusive(locks, 'owner-a')(async () => 1);
    expect(locks.granted).toEqual([drainLockName('owner-a')]);
  });

  it('serialises one owner\'s drains', async () => {
    const locks = fakeLocks();
    const run = createWebLocksRunExclusive(locks, 'a');
    const order = [];
    const gate = deferred();
    const first = run(async () => {
      order.push('first start');
      await gate.promise;
      order.push('first end');
    });
    const second = run(async () => order.push('second'));
    await Promise.resolve();
    expect(order).toEqual(['first start']);
    gate.resolve();
    await Promise.all([first, second]);
    expect(order).toEqual(['first start', 'first end', 'second']);
  });

  it('does not make one owner wait for another', async () => {
    const locks = fakeLocks();
    const gate = deferred();
    const a = createWebLocksRunExclusive(locks, 'a')(() => gate.promise);
    let bRan = false;
    await createWebLocksRunExclusive(locks, 'b')(async () => {
      bRan = true;
    });
    expect(bRan).toBe(true); // while a's drain is still held
    gate.resolve();
    await a;
  });
});

describe('createRequiredWebLocksRunExclusive', () => {
  it('always returns a runner; without Web Locks it rejects before running the task', async () => {
    const run = createRequiredWebLocksRunExclusive(() => null, 'a');
    const task = vi.fn(async () => 1);
    await expect(run(task)).rejects.toBeInstanceOf(WebLocksUnavailableError);
    expect(task).not.toHaveBeenCalled();
  });
  it('asks the browser every time, so it recovers when Web Locks appear', async () => {
    let current = null;
    const run = createRequiredWebLocksRunExclusive(() => current, 'a');
    await expect(run(async () => 1)).rejects.toBeInstanceOf(WebLocksUnavailableError);
    current = createFakeLocks();
    await expect(run(async () => 1)).resolves.toBe(1);
    current = null;
    await expect(run(async () => 1)).rejects.toBeInstanceOf(WebLocksUnavailableError);
  });
  it('uses the owner\'s lock name', async () => {
    const locks = createFakeLocks();
    await createRequiredWebLocksRunExclusive(() => locks, 'owner-a')(async () => 1);
    expect(locks.granted).toEqual([drainLockName('owner-a')]);
  });
});

// runWithLock is what BOTH the outbound drainer and slice 4's inbound pull go through, so they
// report the same three outcomes in the same words. A stand-in pull is used here: it starts only
// once the lock is held, exactly as the drainer's turn does.
describe('runWithLock: one set of outcomes for outbound and inbound sync', () => {
  const task = () => vi.fn(async () => 'done');

  it('lock granted: runs the task once and returns its result', async () => {
    const pull = task();
    const locks = createFakeLocks();
    expect(await runWithLock(createRequiredWebLocksRunExclusive(() => locks, 'a'), pull)).toEqual({ acquired: true, result: 'done' });
    expect(pull).toHaveBeenCalledTimes(1);
    expect(locks.held.size).toBe(0);
  });

  it('no runner, or no Web Locks: unavailable, and the task NEVER starts (an inbound pull stays blocked)', async () => {
    for (const runner of [undefined, null, createRequiredWebLocksRunExclusive(() => undefined, 'a'), createWebLocksRunExclusive(null, 'a')]) {
      const pull = task();
      expect(await runWithLock(runner, pull)).toEqual({ acquired: false, reason: LOCK_STOP_REASON.UNAVAILABLE });
      expect(pull).not.toHaveBeenCalled();
    }
  });

  it('request rejected (or thrown): failed, with the error, and the task never starts', async () => {
    const locks = createFakeLocks();
    locks.failWith = new Error('denied');
    const pull = task();
    const out = await runWithLock(createRequiredWebLocksRunExclusive(() => locks, 'a'), pull);
    expect(out).toEqual({ acquired: false, reason: LOCK_STOP_REASON.FAILED, error: locks.failWith });
    expect(pull).not.toHaveBeenCalled();
    const thrown = await runWithLock(() => { throw new TypeError('bad'); }, pull);
    expect(thrown).toMatchObject({ acquired: false, reason: LOCK_STOP_REASON.FAILED });
    expect(pull).not.toHaveBeenCalled();
  });

  it('the task throwing propagates as itself, is not a lock failure, and the lock is released', async () => {
    const locks = createFakeLocks();
    const run = createRequiredWebLocksRunExclusive(() => locks, 'a');
    await expect(runWithLock(run, async () => { throw new RangeError('work failed'); })).rejects.toBeInstanceOf(RangeError);
    expect(locks.held.size).toBe(0);
    expect((await runWithLock(run, async () => 'next')).result).toBe('next'); // the next holder is not blocked
  });

  it('the stop reasons are the same words the outbound drainer reports', () => {
    expect(LOCK_STOP_REASON).toEqual({ UNAVAILABLE: 'lockUnavailable', FAILED: 'lockFailed' });
  });
});
