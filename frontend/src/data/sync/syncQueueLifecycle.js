// Sync queue lifecycle — pure Dexie state transitions on syncQueue rows.
//
// This file owns:
//   - claiming the next pending entry for processing (atomic
//     read-then-mark, so two concurrent callers can never both claim the
//     same row)
//   - marking a claimed entry as successfully transmitted (delete)
//   - marking a claimed entry as permanently failed (status: 'failed' +
//     lastError, retained)
//   - crash recovery: resetting stale 'processing' rows back to
//     'pending' on startup, so a browser/tab crash mid-request doesn't
//     strand an entry forever in a state nothing will ever pick up again
//
// This file does NOT own:
//   - any HTTP request (that's apiClient.js / a later 6C chunk that
//     calls it)
//   - deciding WHETHER a given failure is transient or permanent (that
//     classification is the caller's job — this module just records
//     whatever outcome it's told)
//   - FIFO drain looping, or a concurrent-drain guard (later 6C chunks)
//   - retry/backoff timing, connectivity listeners, or any UI concern
//
// Status vocabulary (locked, Phase 6C-0 — see docs/ARCHITECTURE.md's
// "Sync model" section for the full contract this implements):
//   'pending'     eligible for processing
//   'processing'  currently claimed by a processor; persisted so a crash
//                 mid-request leaves a durable, recoverable trace
//   'failed'      permanently rejected, retained with lastError, excluded
//                 from automatic processing until a future explicit
//                 recovery mechanism (not implemented in this phase)
//   (no 'done' or 'syncing' state -- successful entries are deleted
//   outright; see recoverStaleProcessingEntries() for why 'processing'
//   must be resumable rather than a second transient state.)

/**
 * @param {import('dexie').Dexie} db A database instance from createDatabase().
 * @returns {{
 *   claimNextPending: () => Promise<object|null>,
 *   markSucceeded: (localId: number) => Promise<void>,
 *   markFailed: (localId: number, lastError: string) => Promise<void>,
 *   recoverStaleProcessingEntries: () => Promise<number>,
 * }}
 */
export function createSyncQueueLifecycle(db) {
  /**
   * Atomically claim the oldest 'pending' entry: read it, and if one
   * exists, mark it 'processing' in the SAME transaction before
   * returning it. Two concurrent calls (e.g. from two drain loops that
   * shouldn't exist per the locked single-drain-guard contract, but this
   * function must still be correct in isolation) can never both claim
   * the same row -- Dexie serializes 'rw' transactions against the same
   * table, so the second caller's read inside its own transaction will
   * see the first caller's 'processing' write once that transaction
   * commits, not the stale 'pending' value.
   *
   * "Oldest" is by ascending localId (Dexie's auto-increment primary
   * key), which is the FIFO ordering locked for Phase 6C -- see
   * docs/ARCHITECTURE.md.
   *
   * @returns {Promise<object|null>} The claimed entry (now with
   *   status: 'processing' in the database, though the returned object
   *   reflects that too), or null if no pending entry exists.
   */
  /**
   * Ids of products whose CREATE entry has failed permanently. The server does not
   * have such a product, so every later entry about it (a product update, a stock
   * event, a change event) would be rejected as "not found" and permanently failed
   * too, losing history that is perfectly valid and could be delivered once the
   * create goes through. Holding them back keeps them intact and in order.
   *
   * A create is recognised ONLY by the explicit `isCreate: true` that
   * productRepository.create() puts on the entry. It is never inferred from the
   * payload: before the sparse-payload change a product UPDATE was also queued as a
   * full snapshot (with `createdAt`), so snapshot shape cannot tell the two apart.
   * Entries queued before the marker existed have none and are therefore not held,
   * whatever they look like. That is the conservative choice: it keeps their old
   * behaviour (later entries are still attempted) rather than risk blocking a product
   * indefinitely because a failed update was mistaken for a failed create.
   *
   * Only a failed CREATE blocks: a failed update or stock event leaves the product on
   * the server, so later entries can still succeed.
   */
  async function productsWithFailedCreate() {
    const failed = await db.syncQueue.where('status').equals('failed').toArray();
    return new Set(
      failed
        .filter((entry) => entry.entityType === 'product' && entry.isCreate === true)
        .map((entry) => entry.entityId)
    );
  }

  /** The product an entry is about, or null for entries that belong to none. */
  function productIdOf(entry) {
    if (entry.entityType === 'product') return entry.entityId;
    if (entry.entityType === 'stockEvent' || entry.entityType === 'productChangeEvent') {
      return entry.payload?.productId ?? null;
    }
    return null;
  }

  async function claimNextPending() {
    return db.transaction('rw', db.syncQueue, async () => {
      // Entries that depend on a product whose create was permanently rejected are
      // skipped (see productsWithFailedCreate). They stay 'pending', untouched.
      const blocked = await productsWithFailedCreate();
      const entry = await db.syncQueue
        .where('status')
        .equals('pending')
        .filter((candidate) => !blocked.has(productIdOf(candidate)))
        .first();

      if (!entry) {
        return null;
      }

      await db.syncQueue.update(entry.localId, { status: 'processing' });
      return { ...entry, status: 'processing' };
    });
  }

  /**
   * Mark a claimed entry as successfully transmitted. Per the locked
   * contract, success deletes the row outright -- there is no 'done'
   * terminal state to transition into. Safe to call on an already-absent
   * localId (no-op) since a crash between a successful send and this
   * call, followed by crash-recovery + a harmless resend, could
   * legitimately race with a delayed duplicate call in edge cases; this
   * function does not need to distinguish "deleted just now" from
   * "already gone."
   *
   * @param {number} localId
   */
  async function markSucceeded(localId) {
    await db.syncQueue.delete(localId);
  }

  /**
   * Mark a claimed entry as permanently failed. The row is retained
   * (never deleted) with status: 'failed' and lastError populated, so
   * the rejected mutation is visible for later diagnosis rather than
   * silently lost. This function does not decide WHETHER a failure is
   * permanent -- the caller has already made that classification (see
   * the locked failure-classification table in docs/PROGRESS.md's
   * Phase 6C-0 entry) before calling this.
   *
   * lastError is a bounded string per the locked contract (not a
   * structured object -- matches the existing documented
   * `lastError: string | null` type, avoiding schema churn). Callers are
   * responsible for constructing a useful, bounded message; this
   * function does not truncate, sanitize, or validate it beyond
   * requiring it to be a non-empty string.
   *
   * @param {number} localId
   * @param {string} lastError
   */
  async function markFailed(localId, lastError) {
    if (typeof lastError !== 'string' || lastError.length === 0) {
      throw new TypeError('markFailed() requires a non-empty string lastError.');
    }
    await db.syncQueue.update(localId, { status: 'failed', lastError });
  }

  /**
   * Crash recovery: reset every entry still marked 'processing' back to
   * 'pending'. Intended to be called once, at processor startup, before
   * normal FIFO processing resumes -- a 'processing' row found at
   * startup can only mean a previous run claimed it and then never
   * reached markSucceeded()/markFailed() (the tab/browser closed or
   * crashed mid-request), since nothing else ever leaves a row in that
   * state between runs.
   *
   * Resetting to 'pending' rather than immediately retrying here is
   * deliberate: recovery is a pure state-repair step, not itself a send
   * attempt -- the actual retry happens through the normal drain that
   * follows, keeping this function simple and side-effect-free beyond
   * the one Dexie write.
   *
   * @returns {Promise<number>} The number of entries reset.
   */
  async function recoverStaleProcessingEntries() {
    const staleEntries = await db.syncQueue
      .where('status')
      .equals('processing')
      .toArray();

    if (staleEntries.length === 0) {
      return 0;
    }

    await db.transaction('rw', db.syncQueue, async () => {
      for (const entry of staleEntries) {
        await db.syncQueue.update(entry.localId, { status: 'pending' });
      }
    });

    return staleEntries.length;
  }

  return {
    claimNextPending,
    markSucceeded,
    markFailed,
    recoverStaleProcessingEntries,
  };
}
