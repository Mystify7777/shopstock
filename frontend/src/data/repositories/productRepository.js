// Product repository.
//
// Persistence boundary for Product records. This file owns:
//   - reading products from IndexedDB
//   - writing products to IndexedDB
//   - enqueuing the corresponding sync queue entries atomically
//   - enforcing the repository-level quantity invariant
//
// This file does NOT own:
//   - product validation (validateProduct() — that is the domain/service)
//   - product construction or patching (createProduct/updateProduct — domain)
//   - ProductChangeEvent construction (service orchestration)
//   - cost/margin/low-stock calculations (domain/pricing)
//   - stock event application (stockEventRepository)
//   - sync queue processing, retries, or network (sync engine, Phase 6)
//
// See docs/ARCHITECTURE.md:
//   "Tracked vs. non-tracked Product fields"
//   "Atomicity of Product state mutations and their ProductChangeEvents"
//   "entityId vs. clientId"
//   "Product creation and ProductChangeEvent (V1 scope decision)"

import { generateId } from '../../domain/shared/ids.js';
import { timestampNow } from '../../domain/shared/dates.js';

// ---------------------------------------------------------------------------
// Error types
//
// Plain subclasses of Error so callers can instanceof-check if they need to
// distinguish a "product not found" case from a general Dexie failure.
// ---------------------------------------------------------------------------

export class ProductNotFoundError extends Error {
  constructor(id) {
    super(`Product not found: ${id}`);
    this.name = 'ProductNotFoundError';
  }
}

export class QuantityMutationError extends Error {
  constructor(stored, attempted) {
    super(
      `productRepository.update() may not modify quantity. ` +
        `Stored: ${stored}, attempted: ${attempted}. ` +
        `Quantity changes must go through stockEventRepository.`
    );
    this.name = 'QuantityMutationError';
  }
}

export class InvalidChangeEventsError extends Error {
  constructor(reason) {
    super(`changeEvents invalid: ${reason}`);
    this.name = 'InvalidChangeEventsError';
  }
}

export class UnrecognizedListOptionError extends Error {
  constructor(key) {
    super(`list() received unrecognized option: "${key}"`);
    this.name = 'UnrecognizedListOptionError';
  }
}

// ---------------------------------------------------------------------------
// Sync queue helpers (private to this module)
// ---------------------------------------------------------------------------

const RECOGNIZED_LIST_OPTIONS = new Set(['includeArchived']);

/**
 * The queue entry for a product's CREATE: the whole product, marked `isCreate: true`.
 * The marker is how the sync queue tells a create from an update (see
 * syncQueueLifecycle.js); it is never inferred from the payload. Everything that
 * creates a product, including the opening-stock path in stockEventRepository, builds
 * its entry here so the marker has one definition.
 *
 * @param {object} product
 */
export function buildProductCreateSyncEntry(product) {
  return { ...buildProductSyncEntry(product), isCreate: true };
}

// Values here are strings, numbers, booleans, null and arrays of strings, so a
// JSON comparison is exact. (A missing field and an explicit null differ.)
const sameValue = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** `id` plus every field of `next` whose value differs from `previous`, minus `quantity`. */
function changedFields(previous, next) {
  const changed = { id: next.id };
  for (const [key, value] of Object.entries(next)) {
    if (key === 'id' || key === 'quantity') continue;
    if (!sameValue(previous[key], value)) changed[key] = value;
  }
  return changed;
}

/**
 * Build a syncQueue entry for a Product state upsert.
 *
 * entityId = product.id  (stable document identity — the server upserts by
 *                          this key, so all mutations to the same product
 *                          target the same remote document)
 * clientId = generateId() (unique per mutation — prevents the server's
 *                          idempotency check from treating a later mutation
 *                          to the same product as a retry of an earlier one)
 *
 * See docs/ARCHITECTURE.md "entityId vs. clientId".
 *
 * `fieldMutations` -- Phase 6E LWW transport metadata. A map, keyed by
 * tracked field name, of { timestamp, eventId } -- one entry per field
 * this specific mutation actually changed, derived directly from
 * `changeEvents` (already fully constructed by buildChangeEvents()
 * before this function is ever called). No new timestamp or id is
 * generated here: `timestamp`/`eventId` are read straight off each
 * already-existing ProductChangeEvent object. Present only inside the
 * queue entry's `payload` -- never added to the `product` object itself,
 * never persisted to the local `products` Dexie table, matching the
 * exact storage-layer-only pattern already established for
 * appliedQuantity/expectedCurrentQuantity (see stockEventRepository.js's
 * own header comment). The backend's atomic per-field LWW comparison
 * (productService.js) is the sole authoritative use of this data --
 * see docs/ARCHITECTURE.md's Phase 6E entry for the full locked contract.
 *
 * CHANGED FIELDS ONLY (#33A). When `previous` (the row being replaced) is given,
 * the payload carries `id`, `fieldMutations` and only the fields whose value
 * differs from `previous`. The backend applies a field that is present and
 * leaves an absent one alone, so a field this mutation did not touch must not be
 * sent: a device holding an older snapshot would otherwise overwrite another
 * device's change to a field that has no per-field timestamp (unit, low-stock
 * settings, margin, notes, photo, purchase date), last arrival winning. The
 * local row stays the full product; only what is queued for the server is
 * sparse. `quantity` is never sent (stock events own it). With no `previous`
 * (a create) the full product is sent, as it must be.
 *
 * @param {object} product
 * @param {object[]} [changeEvents] Already-constructed ProductChangeEvent
 *   objects for THIS mutation (zero or more). Read-only -- never mutated.
 * @param {object|null} [previous] The stored row this mutation replaces.
 */
function buildProductSyncEntry(product, changeEvents = [], previous = null) {
  const fieldMutations = Object.fromEntries(
    changeEvents.map((event) => [
      event.field,
      { timestamp: event.timestamp, eventId: event.id }
    ])
  );

  return {
    entityType: 'product',
    operation: 'upsert',
    entityId: product.id,
    clientId: generateId(),       // fresh per mutation — never reuse product.id
    payload: previous
      ? { ...changedFields(previous, product), fieldMutations }
      : { ...product, fieldMutations },
    attempts: 0,
    status: 'pending',
    createdAt: timestampNow(),
    lastError: null
  };
}

/**
 * Build a syncQueue entry for a ProductChangeEvent insert.
 *
 * entityId = event.id   (stable document identity)
 * clientId = event.id   (safe to reuse here: insert-only events represent
 *                        exactly one mutation, so the entity id and the
 *                        mutation id are the same thing)
 *
 * See docs/ARCHITECTURE.md "entityId vs. clientId".
 */
function buildChangeEventSyncEntry(event) {
  return {
    entityType: 'productChangeEvent',
    operation: 'insert',
    entityId: event.id,
    clientId: event.id,           // insert-only: one event = one mutation
    payload: event,
    attempts: 0,
    status: 'pending',
    createdAt: timestampNow(),
    lastError: null
  };
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Create a product repository backed by the given Dexie database instance.
 *
 * @param {import('dexie').Dexie} db
 */
export function createProductRepository(db) {
  // -------------------------------------------------------------------------
  // getById
  // -------------------------------------------------------------------------

  /**
   * Return a single Product by primary key, or undefined if not found.
   *
   * No sync side effects.
   *
   * @param {string} id
   * @returns {Promise<object|undefined>}
   */
  async function getById(id) {
    return db.products.get(id);
  }

  // -------------------------------------------------------------------------
  // list
  // -------------------------------------------------------------------------

  /**
   * Return all products, defaulting to non-archived only.
   *
   * @param {{ includeArchived?: boolean }} [options]
   * @returns {Promise<object[]>}
   * @throws {UnrecognizedListOptionError} for any unrecognized option key
   */
  async function list(options = {}) {
    for (const key of Object.keys(options)) {
      if (!RECOGNIZED_LIST_OPTIONS.has(key)) {
        throw new UnrecognizedListOptionError(key);
      }
    }

    const { includeArchived = false } = options;

    if (includeArchived) {
      return db.products.toArray();
    }

    // JS filter rather than an IDB boolean key-range query: the inventory
    // is small, and this avoids any reliance on boolean key-range behavior.
    const all = await db.products.toArray();
    return all.filter((p) => p.archived === false);
  }

  // -------------------------------------------------------------------------
  // create
  // -------------------------------------------------------------------------

  /**
   * Persist a new Product and enqueue its sync entry.
   *
   * The product must already have been constructed and validated by the
   * domain layer (createProduct()). This repository does not re-validate.
   *
   * Product creation does not generate ProductChangeEvents in V1 — this is
   * an explicit scope decision, not a derived invariant. See
   * docs/ARCHITECTURE.md "Product creation and ProductChangeEvent (V1 scope
   * decision)".
   *
   * Transaction tables: db.products, db.syncQueue
   *
   * @param {object} product
   * @returns {Promise<object>} The persisted product.
   */
  async function create(product) {
    await db.transaction('rw', db.products, db.syncQueue, async () => {
      await db.products.add(product);
      await db.syncQueue.add(buildProductCreateSyncEntry(product));
    });
    return product;
  }

  // -------------------------------------------------------------------------
  // update
  // -------------------------------------------------------------------------

  /**
   * Persist changes to an existing Product and atomically write its
   * ProductChangeEvents and all corresponding sync entries.
   *
   * Pre-conditions checked before entering the transaction:
   *   1. The product already exists (throws ProductNotFoundError if not).
   *   2. product.quantity matches the currently stored quantity exactly
   *      (throws QuantityMutationError if not — quantity changes must go
   *      through stockEventRepository).
   *   3. changeEvents is an array (throws InvalidChangeEventsError if not).
   *   4. Every entry in changeEvents has productId === product.id (throws
   *      InvalidChangeEventsError on mismatch).
   *
   * An empty changeEvents array is valid and expected for edits to non-
   * tracked fields (e.g. notes, marginOverride). See docs/ARCHITECTURE.md
   * "Tracked vs. non-tracked Product fields".
   *
   * Transaction tables: db.products, db.productChangeEvents, db.syncQueue
   *
   * Atomicity: all writes below succeed together or all roll back. A partial
   * failure (e.g. a write to syncQueue after productChangeEvents has already
   * been written) leaves none of them committed.
   *
   * @param {object} product   Already-patched, already-valid domain Product.
   * @param {object[]} [changeEvents]  Already-constructed ProductChangeEvents.
   * @returns {Promise<object>} The persisted product.
   * @throws {ProductNotFoundError}
   * @throws {QuantityMutationError}
   * @throws {InvalidChangeEventsError}
   */
  async function update(product, changeEvents = []) {
    // --- Pre-transaction invariant checks -----------------------------------

    const existing = await db.products.get(product.id);
    if (!existing) {
      throw new ProductNotFoundError(product.id);
    }

    if (product.quantity !== existing.quantity) {
      throw new QuantityMutationError(existing.quantity, product.quantity);
    }

    if (!Array.isArray(changeEvents)) {
      throw new InvalidChangeEventsError(
        `expected an array, got ${typeof changeEvents}`
      );
    }

    for (const event of changeEvents) {
      if (event == null) {
        throw new InvalidChangeEventsError(
          `changeEvents contains a null or undefined entry`
        );
      }
      if (event.productId !== product.id) {
        throw new InvalidChangeEventsError(
          `event.productId "${event.productId}" does not match product.id "${product.id}"`
        );
      }
    }

    // --- Atomic transaction -------------------------------------------------
    //
    // Tables explicitly included in the transaction scope:
    //   db.products           — the product row itself
    //   db.productChangeEvents — one row per tracked-field change
    //   db.syncQueue          — one entry per change event + one for the product
    //
    // All three tables are named here. A transaction that only *appears* atomic
    // because one table is missing from the scope is a latent correctness bug —
    // Dexie silently allows writes to tables outside the transaction's scope,
    // which means those writes are NOT rolled back if the transaction aborts.

    return db.transaction(
      'rw',
      db.products,
      db.productChangeEvents,
      db.syncQueue,
      async () => {
        // Read the row being replaced inside the transaction, so the queued payload
        // is the difference from exactly what is overwritten.
        const previous = await db.products.get(product.id);
        if (!previous) throw new ProductNotFoundError(product.id);
        return writeProductUpdate(previous, product, changeEvents);
      }
    );
  }

  /**
   * Write a product update, its change events and their queue entries. MUST run
   * inside a transaction that covers products, productChangeEvents and syncQueue.
   *
   * A metadata update never writes quantity. A stock event committed since the caller
   * read its copy has already moved the stored quantity, and writing the caller's older
   * copy back would silently undo it, so the quantity stored right now is the one that
   * stays. (Normally they are equal and the caller's object is stored and returned as is.)
   */
  async function writeProductUpdate(previous, product, changeEvents) {
    const stored = previous.quantity === product.quantity ? product : { ...product, quantity: previous.quantity };
    await db.products.put(stored);

    for (const event of changeEvents) {
      await db.productChangeEvents.add(event);
      await db.syncQueue.add(buildChangeEventSyncEntry(event));
    }

    await db.syncQueue.add(buildProductSyncEntry(stored, changeEvents, previous));
    return stored;
  }

  /**
   * Update a product by working out the new version FROM THE ROW AS IT IS STORED, all
   * inside one transaction: read the latest row, let `compute` produce the new version
   * and its change events from it, and write them. Nothing can change the product
   * between the read and the write, because Dexie runs overlapping read-write
   * transactions one after the other. So two edits to different fields, from two tabs
   * or two quick saves, both survive: each one is computed from the result of the
   * previous, instead of both starting from the same older copy and the second
   * overwriting the first.
   *
   * `compute` runs inside the transaction and must be SYNCHRONOUS (awaiting anything
   * that is not a Dexie call would end the transaction). It is given the stored product
   * and returns `{ product, changeEvents }` to write, or null/undefined to write nothing.
   *
   * @param {string} productId
   * @param {(current: object) => ({ product: object, changeEvents?: object[] } | null | undefined)} compute
   * @returns {Promise<{ written: boolean, product: object }>} The stored product (the
   *   current one when nothing was written).
   * @throws {ProductNotFoundError} If the product does not exist.
   */
  async function updateLatest(productId, compute) {
    if (typeof compute !== 'function') {
      throw new TypeError('updateLatest requires a compute function.');
    }

    return db.transaction(
      'rw',
      db.products,
      db.productChangeEvents,
      db.syncQueue,
      async () => {
        const previous = await db.products.get(productId);
        if (!previous) throw new ProductNotFoundError(productId);

        const outcome = compute(previous);
        if (outcome != null && typeof outcome.then === 'function') {
          throw new TypeError('updateLatest: compute must be synchronous; an async compute would end the transaction.');
        }
        if (outcome == null) return { written: false, product: previous };

        const { product, changeEvents = [] } = outcome;
        if (product == null || typeof product !== 'object' || product.id !== productId) {
          throw new InvalidChangeEventsError('compute must return a product with the same id');
        }
        if (!Array.isArray(changeEvents)) {
          throw new InvalidChangeEventsError(`expected an array, got ${typeof changeEvents}`);
        }
        for (const event of changeEvents) {
          if (event == null || event.productId !== productId) {
            throw new InvalidChangeEventsError('every change event must be for this product');
          }
        }

        const stored = await writeProductUpdate(previous, product, changeEvents);
        return { written: true, product: stored };
      }
    );
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  return {
    getById,
    list,
    create,
    update,
    updateLatest
  };
}