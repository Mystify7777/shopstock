// One drain at a time ACROSS TABS (and installed-app windows).
//
// syncDrainer's single-flight guard is a variable inside one tab, so two tabs open
// on the same IndexedDB can drain the same queue at once. Each claim is atomic, so
// no entry is claimed twice, but the ORDER is not: while tab A is still sending a
// product's create, tab B can claim and send that product's stock event, which the
// server rejects as "not found", and a permanent rejection is never retried. Stock
// events are order-sensitive in general (a reversal before the event it reverses
// fails the same way). A drain's start-up also resets every 'processing' entry to
// 'pending', including one another tab is sending right now.
//
// The Web Locks API gives the missing guarantee: a named lock granted to one holder
// at a time, queued FIFO, and released automatically when the holder's page closes
// or crashes. So a second drain WAITS for the first, then finds whatever is left
// (usually nothing), and an entry abandoned by a closed tab is recovered by the next
// holder, with no one else sending in the meantime.
//
// Where the API is missing (older browsers, some test environments) this returns
// undefined and the drainer behaves exactly as before.

export const DRAIN_LOCK_NAME = 'shopstock-sync-drain';

// Each owner has its own queue in its own database (#39 P2), so each owner has its own lock: two
// accounts' drains never wait for each other, and one account's drain is still serialised across
// tabs. Slice 4's pull takes this same lock.
/** @param {string} [ownerId] @returns {string} */
export function drainLockName(ownerId) {
  return ownerId ? `${DRAIN_LOCK_NAME}:${ownerId}` : DRAIN_LOCK_NAME;
}

/**
 * @param {{ request: Function } | undefined} [locks] A LockManager; defaults to navigator.locks.
 * @param {string} [ownerId] the owner whose queue this lock guards
 * @returns {((task: () => Promise<any>) => Promise<any>) | undefined}
 */
export function createWebLocksRunExclusive(locks = globalThis.navigator?.locks, ownerId) {
  if (!locks || typeof locks.request !== 'function') return undefined;
  const name = drainLockName(ownerId);
  return (task) => locks.request(name, () => task());
}
