// StockEvent transactional service -- Phase 5E, Pass 4.
//
// This is the ONLY backend-controlled path for mutating Product.quantity.
// PUT /api/products/:id explicitly and permanently rejects `quantity` in
// its payload (Phase 5D) -- this file is where that authority actually
// lives.
//
// Locked transaction ordering (do not reorder without re-locking the
// contract -- this exact order was specified because of a real retry-
// breaking bug found during contract review, see the idempotency-first
// rule below):
//
//   BEGIN TRANSACTION
//     1. idempotency check       -- existing StockEvent for {_id, ownerId}?
//                                    YES -> return it immediately, NO
//                                    further checks, NO mutation.
//     2. load owned Product      -- {_id: productId, ownerId}. Missing ->
//                                    NOT_FOUND.
//     3. reversal validation, if reversalOf is present -- load original,
//        verify ownership, verify not already reversed, verify the
//        SAME productId as the original, verify the OPPOSITE type, and
//        verify payload.quantity === original.appliedQuantity. These
//        checks make a reversal refer to the event it actually undoes.
//     4. REMOVE quantity-consistency rule -- ADD is never rejected only
//        because expectedCurrentQuantity is stale. A REMOVE that does
//        not exceed the client's expected quantity is accepted when
//        the server currently has at least the requested quantity. A
//        client-confirmed over-removal (quantity > expectedCurrentQuantity)
//        is accepted only when the server quantity still equals that
//        expected quantity. REMOVE reversals are stricter: they must fit
//        the current server quantity and are never clamped.
//     5. compute appliedQuantity + nextQuantity (mirrors
//        applyStockEvent.js exactly -- ADD adds in full; REMOVE clamps
//        at 0 and appliedQuantity may be less than the requested
//        quantity).
//     6. insert StockEvent
//     7. update Product.quantity
//     8. if reversal, patch original.reversedBy
//   COMMIT
//
// WHY idempotency must run first, before the concurrency check: a
// successful request advances product.quantity away from whatever
// expectedCurrentQuantity the client sent. If the client's response was
// lost (network drop, timeout) and it retries with the SAME event id AND
// the SAME (now-stale) expectedCurrentQuantity, checking concurrency
// before idempotency would reject a request that already fully
// succeeded -- punishing the exact retry behavior a reliable client is
// supposed to perform. Checking "does this event already exist" FIRST,
// and returning immediately if so, makes retries safe regardless of how
// stale the retried expectedCurrentQuantity has become.

import { runLoggedWrite } from './loggedWrite.js';
import { AppError } from '../middleware/AppError.js';
import { assertIdentityAgreement, assertValidStockEventPayload } from './stockEventValidation.js';

const MONGO_DUPLICATE_KEY_ERROR_CODE = 11000;

/**
 * Compute appliedQuantity and nextQuantity for a stock event, mirroring
 * frontend/src/domain/stock/applyStockEvent.js exactly:
 *   ADD:    appliedQuantity = quantity;            nextQuantity = current + quantity
 *   REMOVE: appliedQuantity = min(quantity, current); nextQuantity = max(current - quantity, 0)
 *
 * REMOVE never drives nextQuantity negative, and appliedQuantity can be
 * LESS than the requested quantity when the removal exceeds what's
 * available -- this is the exact value that must be captured at this
 * moment, since it cannot be reconstructed later from the event alone.
 *
 * @param {'ADD'|'REMOVE'} type
 * @param {number} quantity requested quantity (event.quantity)
 * @param {number} currentQuantity product.quantity before this event
 * @returns {{ appliedQuantity: number, nextQuantity: number }}
 */
function computeQuantityMutation(type, quantity, currentQuantity) {
  if (type === 'ADD') {
    return {
      appliedQuantity: quantity,
      nextQuantity: currentQuantity + quantity
    };
  }
  // REMOVE
  const appliedQuantity = Math.min(quantity, currentQuantity);
  return {
    appliedQuantity,
    nextQuantity: currentQuantity - appliedQuantity
  };
}

/**
 * @param {import('mongoose').Model} StockEventModel
 * @param {import('mongoose').Model} ProductModel
 */
/**
 * Whether a REMOVE may apply to the quantity the server holds now. An accepted event must
 * take effect by the same amount here as on the device that made it, because a later
 * reversal sends that device's appliedQuantity:
 *   - over-removal on the device (quantity > expected): only if the server still holds
 *     exactly the quantity the user confirmed against;
 *   - otherwise, and for any reversal of an ADD: only if it fits. Never clamped.
 * ADDs always apply.
 *
 * @throws {AppError} QUANTITY_CONSISTENCY_CONFLICT
 */
function assertQuantityAllowed({ type, quantity, expectedCurrentQuantity }, current, isReversal) {
  if (type !== 'REMOVE') return;

  const confirmedOverRemoval = !isReversal && quantity > expectedCurrentQuantity;
  const allowed = confirmedOverRemoval ? current === expectedCurrentQuantity : current >= quantity;
  if (!allowed) {
    throw new AppError(
      'QUANTITY_CONSISTENCY_CONFLICT',
      `Cannot remove ${quantity}: the device expected ${expectedCurrentQuantity} ` +
        `but the product's quantity is ${current}.`
    );
  }
}

export function createStockEventService(StockEventModel, ProductModel) {
  /**
   * List stock events for a product, ownership-scoped, chronological.
   *
   * @param {string} ownerId
   * @param {{ productId?: string, includeReversed?: boolean }} options
   */
  async function list(ownerId, options = {}) {
    const { productId, includeReversed = true } = options;
    const filter = { ownerId };
    if (productId) filter.productId = productId;
    // includeReversed defaults to true because a reversed event is still
    // a real historical fact (PRD Section 13/15: history must never be
    // silently hidden, only ever compensated by a new event) -- unlike
    // "archived" on Product/classifications, "reversed" is not a
    // visibility toggle, so there is no includeReversed=false-by-default
    // convention to mirror here.
    if (includeReversed === false) filter.reversedBy = null;
    return StockEventModel.find(filter).sort({ recordedAt: 1 }).lean();
  }

  /**
   * Process a StockEvent: validate, enforce ownership + optimistic
   * concurrency, apply the quantity mutation, and persist the event
   * alongside the updated Product, all in one transaction. Idempotent by
   * event id -- a retried request with the same id and owner returns the
   * already-persisted event without mutating quantity a second time.
   *
   * @param {string} ownerId
   * @param {string} urlId
   * @param {unknown} rawPayload
   * @returns {Promise<object>} the persisted (or already-existing) event
   * @throws {AppError} VALIDATION_ERROR | NOT_FOUND |
   *   QUANTITY_CONSISTENCY_CONFLICT | ALREADY_REVERSED | CONFLICT
   */
  async function processEvent(ownerId, urlId, rawPayload) {
    assertIdentityAgreement(urlId, rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload) ? rawPayload.id : undefined);
    const validated = assertValidStockEventPayload(rawPayload);

    try {
      return await runLoggedWrite(ownerId, async (session) => {
        let result;
        // Step 1 -- idempotency check, FIRST, before anything else that
        // could reject a request whose effects already committed.
        const existing = await StockEventModel.findOne(
          { _id: urlId, ownerId },
          null,
          { session }
        ).lean();
        if (existing) {
          result = existing;
          return { result }; // no further checks, no mutation -- genuine no-op retry
        }

        // Step 2 -- load owned Product.
        const product = await ProductModel.findOne(
          { _id: validated.productId, ownerId },
          null,
          { session }
        ).lean();
        if (!product) {
          throw new AppError('NOT_FOUND', 'Product not found.');
        }

        // Step 3 -- reversal validation, when this event is a reversal.
        let originalEvent = null;
        if (validated.reversalOf) {
          originalEvent = await StockEventModel.findOne(
            { _id: validated.reversalOf, ownerId },
            null,
            { session }
          ).lean();
          if (!originalEvent) {
            throw new AppError('NOT_FOUND', 'The event being reversed was not found.');
          }
          if (originalEvent.reversedBy != null) {
            throw new AppError('ALREADY_REVERSED', 'This event has already been reversed.');
          }
          if (originalEvent.productId !== validated.productId) {
            throw new AppError(
              'VALIDATION_ERROR',
              'A reversal must belong to the same product as the original event.'
            );
          }
          const expectedReversalType = originalEvent.type === 'ADD' ? 'REMOVE' : 'ADD';
          if (validated.type !== expectedReversalType) {
            throw new AppError(
              'VALIDATION_ERROR',
              `A reversal of an ${originalEvent.type} event must be ` +
                `${expectedReversalType}, not ${validated.type}.`
            );
          }
          if (validated.quantity !== originalEvent.appliedQuantity) {
            throw new AppError(
              'VALIDATION_ERROR',
              `A reversal's quantity must equal the original event's applied ` +
                `quantity (${originalEvent.appliedQuantity}), not the requested ` +
                `value (${validated.quantity}).`
            );
          }
        }

        // Step 4 -- REMOVE quantity consistency. expectedCurrentQuantity is not
        // an exact-match precondition: ADD always proceeds, and a REMOVE is
        // accepted according to the requested-vs-confirmed amount and the
        // quantity the server holds now. Reversal validation above remains
        // stricter and runs first (so a losing reversal is ALREADY_REVERSED).
        assertQuantityAllowed(validated, product.quantity, originalEvent !== null);

        // Step 5 -- compute the mutation.
        const { appliedQuantity, nextQuantity } = computeQuantityMutation(
          validated.type,
          validated.quantity,
          product.quantity
        );

        const eventDoc = {
          _id: urlId,
          ownerId,
          productId: validated.productId,
          type: validated.type,
          quantity: validated.quantity,
          appliedQuantity,
          costPerUnit: validated.costPerUnit,
          purchaseDate: validated.purchaseDate,
          recordedAt: new Date(validated.recordedAt),
          comment: validated.comment,
          reversalOf: validated.reversalOf,
          reversedBy: null
        };

        // Step 6 -- insert StockEvent. A cross-owner _id collision
        // surfaces here as a duplicate-key error, caught below and
        // translated to CONFLICT, same pattern as every prior slice.
        await StockEventModel.create([eventDoc], { session });

        // Step 7 -- update Product.quantity. Scoped to {_id, ownerId}
        // exactly like every other write in this project -- this is
        // belt-and-suspenders here since step 2 already proved
        // ownership, but the write itself stays self-defending rather
        // than relying solely on an earlier read. matchedCount is
        // checked explicitly rather than assumed: for code whose entire
        // purpose is atomic inventory correctness, a silent zero-match
        // write should fail loudly, not be quietly trusted because the
        // read a moment earlier happened to succeed.
        const productUpdate = await ProductModel.updateOne(
          { _id: validated.productId, ownerId },
          { $set: { quantity: nextQuantity } },
          { session }
        );
        if (productUpdate.matchedCount !== 1) {
          throw new AppError('NOT_FOUND', 'Product not found.');
        }

        // Step 8 -- patch the original event's reversedBy, if this was
        // a reversal. The ONE mutation ever made to an existing
        // stock-event document, per reversal.js's domain contract.
        // Same matchedCount discipline as the product update above.
        if (originalEvent) {
          const reversalUpdate = await StockEventModel.updateOne(
            { _id: originalEvent._id, ownerId },
            { $set: { reversedBy: urlId } },
            { session }
          );
          if (reversalUpdate.matchedCount !== 1) {
            throw new AppError('NOT_FOUND', 'The event being reversed was not found.');
          }
        }

        const changed = [[StockEventModel, urlId], [ProductModel, validated.productId]];
        if (originalEvent) changed.push([StockEventModel, originalEvent._id]);
        return { result: eventDoc, changed };
      });
    } catch (err) {
      if (err && err.code === MONGO_DUPLICATE_KEY_ERROR_CODE) {
        // The unique (ownerId, reversalOf) index is the database guard behind the check above.
        if (err.keyPattern?.reversalOf) {
          throw new AppError('ALREADY_REVERSED', 'This event has already been reversed.');
        }
        throw new AppError(
          'CONFLICT',
          "This id is already in use by another owner's record."
        );
      }
      throw err;
    }
  }

  return { list, processEvent };
}
