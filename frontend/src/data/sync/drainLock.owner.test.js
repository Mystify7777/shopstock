// #39 P2: the drain lock is per owner.
import { describe, it, expect } from 'vitest';
import { createWebLocksRunExclusive, drainLockName, DRAIN_LOCK_NAME } from './drainLock.js';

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
