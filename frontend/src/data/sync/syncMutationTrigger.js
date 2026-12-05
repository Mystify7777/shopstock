// Sync mutation trigger — drains the sync queue promptly after a local mutation
// has been durably committed (issue #41).
//
// Before this existed, syncDrainer.drain() was called from exactly three places:
// authenticated startup, a successful login, and the browser's 'online' event
// (syncTriggers.js and LoginPage). Nothing called it after a local mutation, so a
// signed-in, online user's changes sat in the queue ("Pending N changes waiting to
// sync") until the next reload or reconnect.
//
// This file owns:
//   - ONE seam: a Dexie hook on the syncQueue table. Every local mutation enqueues
//     its sync entries by adding rows to that table (products, stock events,
//     classifications, change events, all inside the repository's own transaction),
//     so hooking the table covers every mutation without touching any repository
//     or service, and without them knowing that sync exists.
//   - WHEN: the hook arms a listener on the row's transaction. A transaction's
//     'complete' event fires only after it has COMMITTED, so the entry is durably
//     persisted before anything is sent, and a rolled-back mutation (which writes no
//     entry) never triggers a drain. One transaction that adds several entries
//     (a stock event adds two) triggers once.
//   - skipping the drain while the browser reports offline: the entry simply stays
//     queued, and the existing 'online' trigger drains it on reconnect.
//   - closing one gap in drainer's single-flight guard (below).
//
// This file does NOT own, and does not change:
//   - the drain loop, FIFO order, retries, failure classification, single-flight
//     guard, startup/login/online triggers, idempotency, or authentication. It only
//     ever calls syncDrainer.drain(), exactly as the other triggers do. Draining is
//     never parallelized: stock mutations have ordering semantics.
//   - background sync. A closed tab cannot run JavaScript; its queue survives in
//     IndexedDB and the next startup drains it, as before.
//
// Like the 'online' trigger, it does not check auth state itself. The drainer does:
// while signed out, drain() returns at once with reason 'signedOut' and leaves every
// entry pending (syncDrainer.js), so a mutation made before the first sign-in waits
// for the login screen's or startup's drain instead of being marked failed.
//
// The single-flight gap this closes. drain() called while a drain is running
// returns that same drain. If the running drain has already seen an empty queue and
// is only moments from finishing, an entry committed in that instant is joined to a
// drain that will never look again, and would wait for the next trigger. So after a
// drain that finished NORMALLY (the queue was exhausted, not stopped by a failure),
// this checks whether anything is still 'pending' and, if so, drains again. After a
// drain that was STOPPED by a failure it does not: the server is failing, and
// retrying in a loop would hammer it. The next mutation, reconnect or startup
// retries, as before.

const MAX_PASSES = 5;

function defaultIsOnline() {
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

/**
 * @param {{
 *   db: import('dexie').Dexie,
 *   syncDrainer: ReturnType<import('./syncDrainer.js').createSyncDrainer>,
 *   isOnline?: () => boolean,
 * }} deps
 * @returns {() => void} An unsubscribe function, for callers that need to tear the
 *   trigger down (e.g. tests).
 */
export function registerMutationSyncTrigger({ db, syncDrainer, isOnline = defaultIsOnline }) {
  if (!db || !syncDrainer) {
    throw new TypeError('registerMutationSyncTrigger requires { db, syncDrainer }.');
  }

  const armed = new WeakSet();
  let draining = false;
  let dirty = false;

  async function run() {
    draining = true;
    try {
      for (let pass = 0; pass < MAX_PASSES; pass += 1) {
        dirty = false;
        const result = await syncDrainer.drain();
        if (result.stopped) return;
        const pending = await db.syncQueue.where('status').equals('pending').count();
        // Synchronous from here to the finally block: nothing can commit between
        // this check and `draining` going false, so no request is ever dropped.
        if (pending === 0 && !dirty) return;
      }
    } finally {
      draining = false;
    }
  }

  // A mutation just committed.
  function request() {
    if (!isOnline()) return;
    if (draining) {
      dirty = true;
      return;
    }
    // Not awaited, and not swallowed: same as the 'online' trigger. drain() resolves
    // normally for every outcome it owns, so a rejection is a genuine defect.
    void run();
  }

  function onCreating(_primKey, _row, transaction) {
    if (armed.has(transaction)) return;
    armed.add(transaction);
    transaction.on('complete', request);
  }

  db.syncQueue.hook('creating', onCreating);
  return () => db.syncQueue.hook('creating').unsubscribe(onCreating);
}
