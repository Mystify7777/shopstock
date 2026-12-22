git ap# ShopStock — Build Progress

Tracking implementation against the phase plan. Update this file whenever a
file is completed, so any session can pick up exactly where the last left
off.

## Phase 0 — Scaffold ✅

- [x] Folder structure (frontend, backend, shared, docs)
- [x] Root README, .gitignore
- [x] docs/PRD.md, docs/BUILD_BRIEF.md (copied from source)
- [x] docs/ARCHITECTURE.md
- [x] frontend/package.json, vite.config.js, index.html
- [x] backend/package.json, server.js skeleton, .env.example
- [x] shared/constants.js (default units/categories/locations, config)

## Phase 0.5 — Architecture correction pass ✅

Review caught several places the original scaffold risked two competing
sources of truth. All corrected in `docs/ARCHITECTURE.md` before any domain
code was written:

- [x] Removed `syncStatus` from `StockEvent`/`ProductChangeEvent` — sync
      state now lives only in `SyncQueueEntry`.
- [x] `Product.quantity` formalized as materialized state derived from the
      `StockEvent` stream (event stream is authoritative on disagreement).
- [x] Metadata conflict semantics formalized: event = "what was attempted,"
      `Product[field]` = "what's currently accepted."
- [x] `PhotoStorage` interface introduced — no provider (Cloudinary etc.)
      hardwired into domain/sync code.
- [x] Dexie schema migrations made mandatory from `version(1)` onward, with
      a test-harness requirement before Phase 2's first real schema ships.
- [x] Clarified "average known cost" is a shop metric, not accounting
      inventory valuation (no FIFO/LIFO/weighted-average-cost).

- [x] Removed leftover `SYNC_STATUS` constant from `shared/constants.js`
      (caught during Phase 1 kickoff review — it contradicted the Phase 0.5
      decision that only `SyncQueueEntry` tracks sync state; a comment now
      marks its intentional absence so it isn't accidentally re-added).

## Phase 1 — Domain Model (pure logic, no UI) — ✅ COMPLETE

Target files (one at a time):

- [x] `frontend/src/domain/shared/ids.js` — UUID generation (uuid v4, via
      the `uuid` package v11). Tested: 12 test cases, 12 passing
      (`tests/domain/shared/ids.test.js`) — uniqueness across 10k
      generations, UUID v4 shape, and `isValidId` edge cases (empty,
      whitespace, null, undefined, number, object, array).
- [x] `frontend/src/domain/shared/dates.js` — ISO-8601-string domain
      representation, with an explicit split between date-only values
      (`"YYYY-MM-DD"`, local calendar day — `purchaseDate`,
      `latestPurchaseDate`) and timestamps (full UTC instant with
      milliseconds — `recordedAt`, `createdAt`, `updatedAt`). No `Date`
      objects cross into/out of these helpers; only ISO strings do.
      Tested: 36 test cases, 36 passing
      (`tests/domain/shared/dates.test.js`) — includes invalid-calendar-day
      rejection (`2026-02-30`, `2026-02-29` non-leap-year), format
      boundaries (midnight/noon 12-hour formatting, month-index off-by-one
      traps), and string-comparison correctness across year/month
      boundaries. Verified passing under three different `TZ` settings
      (`America/Los_Angeles`, `Asia/Kolkata`, `Pacific/Kiritimati`) to
      confirm the date-only/timestamp split is genuinely timezone-safe,
      not just correct in the container's default UTC.
- [x] `frontend/src/domain/product/productValidation.js` — the PRD §4.1
      identity rule (name OR photo required, both empty is invalid) plus
      structural invariants (quantity/threshold non-negative, margin
      finite, locationIds/tagIds are arrays, id shape). Deliberately does
      NOT validate UI/form state, referenced-id existence, or photo-capture
      mechanics — those belong to the UI layer or repositories, not domain.
      Tested: 35 test cases, 35 passing
      (`tests/domain/product/productValidation.test.js`) — covers all
      three valid identity combinations (name-only, photo-only, both),
      whitespace-only name/photo treated as absent, zero and decimal
      quantity accepted, negative margin accepted (loss-leader pricing is
      legitimate), null threshold/margin accepted (means "use global
      default"), and multiple simultaneous errors accumulating rather than
      short-circuiting at the first one.
- [x] `frontend/src/domain/product/productFactory.js` — `createProduct()`
      builds a new product with every field explicitly defaulted (never
      `undefined`: `quantity: 0`, `archived: false`, `locationIds: []`,
      `tagIds: []`, nullable fields default to `null`). `updateProduct()`
      applies a strict PATCH (omitted key = untouched; explicit `null`/`0`/
      `false`/`''` = applied as given, never treated as "missing"). `id`,
      `createdAt`, and `quantity` are locked fields — `updateProduct()`
      throws (not silently ignores) if a patch touches any of them, since
      quantity may only be set at creation or via `applyStockEvent.js`
      (docs/ARCHITECTURE.md). The factory does not decide when
      `ProductChangeEvent`s should be created — that's service-layer
      orchestration, out of scope here by design.
      Tested: 38 test cases, 38 passing
      (`tests/domain/product/productFactory.test.js`) — covers default
      completeness (no field ever `undefined`), patch-vs-merge semantics
      (explicit `null`/`0`/`false`/`''` distinguished from omission),
      `updatedAt` strictly increasing on every patch, immutability of the
      original object, re-validation surfacing new errors after a patch,
      and the quantity lock specifically (rejects 37, rejects the
      product's own current value, rejects 0 — inclusion in the patch is
      itself the error, independent of the value). Full suite (121 tests
      across 4 files) run three times back-to-back with no flakiness.
- [x] `frontend/src/domain/pricing/costCalculations.js` — pure projection
      over stock-addition events only (REMOVE events ignored entirely —
      this file computes cost, not stock level). `calculateCostProjection()`
      returns `{ latestCost, averageKnownCost, knownCostQuantity,
      totalQuantity }`. "Latest" is resolved by `recordedAt`, explicitly
      NOT by array position or `purchaseDate` (backdated/out-of-order
      entries must still resolve correctly). Unknown-cost units are
      excluded from `averageKnownCost`'s divisor entirely — never treated
      as ₹0, never backfilled. `estimateCostForUnknownStock()` is a
      separate, explicitly-labelled function (`{ estimatedCostPerUnit,
      isEstimate: true }`) per PRD §18, so an estimate can never be
      silently returned where a recorded fact was expected. No IndexedDB/
      MongoDB/Product knowledge; consumes plain event objects only.
      Tested: 18 test cases, 18 passing
      (`tests/domain/pricing/costCalculations.test.js`) — reproduces the
      PRD §17 worked example exactly (20×₹50, 10×₹55, 5×unknown →
      latestCost ₹55, averageKnownCost ₹51.67, 30 of 35 units), proves
      "latest" is determined by `recordedAt` even when events are fed
      out of array order and even when `purchaseDate` would suggest a
      different answer, confirms REMOVE events and zero-quantity events
      are excluded, confirms a recorded cost of ₹0 (e.g. a free sample) is
      treated as known-cost rather than unknown, and confirms the input
      array/events are never mutated. Full suite now 139 tests, all
      passing.
- [x] `frontend/src/domain/pricing/marginCalculations.js` — three
      deliberately separate functions: `resolveMargin(global, override)`
      (override wins if a finite number, including 0 or negative;
      null/undefined falls back to global), `calculateSuggestedSellingPrice
      (cost, marginPercent)` (solves `price = cost / (1 - margin/100)`;
      returns `{ suggestedPrice: null, reason }` at margin === 100%
      (division by zero) and margin > 100% (meaningless), otherwise a
      valid price — including for negative margins, which produce a
      below-cost price for deliberate loss-leader pricing), and
      `calculateActualMargin(cost, sellingPrice)` (solves the inverse,
      `margin = (price - cost) / price × 100`; returns `{ marginPercent:
      null, reason }` only when sellingPrice is exactly 0). Uses GROSS
      MARGIN (percentage of selling price) throughout, never markup
      (percentage of cost) — the file's header comment states this
      explicitly since the two are easily confused and disagree
      numerically on identical inputs. Neither function knows or decides
      which cost figure (averageKnownCost vs. an explicit estimate) it's
      being handed — that choice stays with the caller.
      Tested: 24 test cases, 24 passing
      (`tests/domain/pricing/marginCalculations.test.js`) — reproduces the
      PRD §20 worked example exactly (cost ₹80, 20% margin → ₹100),
      explicitly proves the result is NOT the markup-style answer (₹96),
      round-trips `calculateSuggestedSellingPrice` →
      `calculateActualMargin` back to the original margin across nine
      values from -20% to 99%, and covers both margin boundary cases
      (exactly 100% and above 100%) plus the sellingPrice === 0 boundary
      on the inverse function. Full suite now 163 tests, all passing.
- [x] `frontend/src/domain/stock/stockEventFactory.js` —
      `createAddStockEvent()` and `createRemoveStockEvent()`. Enforces:
      `recordedAt` is ALWAYS factory-generated and never reads a caller-
      supplied value (proven by a test that attempts to inject a fake
      `recordedAt` and confirms it's ignored — this matters because
      `costCalculations.js`'s "latest known cost" already depends on
      `recordedAt` being trustworthy); `purchaseDate` defaults to today
      but is only ever accepted on ADD (REMOVE has no purchaseDate
      parameter at all — a call-site error, not a silent no-op, if
      attempted); cost is recorded exactly as given, never looked up or
      defaulted by the factory itself (prefilling a form field is a UI
      concern per PRD §11.1); an absent/empty/whitespace-only comment
      always normalizes to `null`, never to the literal string "No
      justification provided" (that phrase is display text the UI adds
      later, not stored fake user input); REMOVE construction does not
      check or warn about removing more than available stock (PRD §12 —
      that's a caller/UI decision made before construction, using
      `Product.quantity`); neither function touches `Product.quantity`.
      Tested: 40 test cases, 40 passing
      (`tests/domain/stock/stockEventFactory.test.js`). Full suite now
      203 tests, all passing.
- [x] `frontend/src/domain/stock/applyStockEvent.js` — the sole writer of
      the next `Product.quantity`. `applyStockEvent(currentQuantity,
      event)` → `{ nextQuantity, appliedQuantity }` (see "UPDATE after
      review" below for why this is an object, not a bare number). ADD
      adds; REMOVE subtracts and is CLAMPED AT 0 rather than going
      negative or being rejected — this resolves a real tension between
      PRD §12 (over-removal must be *allowed* after a warning) and
      `productValidation.js` (quantity can never be negative): the
      `StockEvent` itself is recorded exactly as requested (e.g.
      `quantity: 8` even if only 5 were available) and is never mutated to
      fit; only the materialized `Product.quantity` is floored at 0. The
      warning itself is not this function's concern — a separate,
      side-effect-free `wouldOverRemove(currentQuantity, event)` exists
      purely to drive that UI prompt before construction/application, and
      has no effect on what `applyStockEvent()` does. Full reasoning
      recorded in `docs/ARCHITECTURE.md` under "The over-removal
      reconciliation." This function throws (does not silently tolerate)
      on a malformed event or a negative starting quantity, since either
      reaching this point indicates an upstream bug, not a case to handle
      gracefully.
      UPDATE after review: initially returned a bare `nextQuantity`
      number. Review of `reversal.js` surfaced a real bug this shape
      enabled — reversing a clamped over-removal would blindly re-add the
      event's *requested* quantity, manufacturing inventory that never
      existed (quantity 5, REMOVE 8 → clamped 0 → naive reversal → 8, not
      back to 5). Fixed by returning `{ nextQuantity, appliedQuantity }`:
      `appliedQuantity` is the TRUE effect on inventory (`event.quantity`
      for ADD; `min(event.quantity, currentQuantity)` for REMOVE), only
      knowable at the exact moment of applying against a specific
      `currentQuantity`, and threaded through to `reversal.js` by whatever
      commits the event. Full corrected reasoning in
      `docs/ARCHITECTURE.md`, "Reversal and `appliedQuantity`."
      Tested: 28 test cases, 28 passing
      (`tests/domain/stock/applyStockEvent.test.js`) — covers ordinary
      ADD/REMOVE, the exact clamping scenario (current 5, remove 8 →
      nextQuantity 0), confirms `appliedQuantity` equals the requested
      quantity when unclamped and the true smaller amount when clamped,
      confirms `appliedQuantity === currentQuantity - nextQuantity`
      always holds in the clamped case, confirms the event itself is
      never mutated, confirms `nextQuantity` is never negative and
      `appliedQuantity` never exceeds what was available across a matrix
      of combinations including decimals, and a combined-flow test
      demonstrating `wouldOverRemove()` + `applyStockEvent()` used
      together with `appliedQuantity` explicitly retained for a possible
      later reversal.
- [x] `frontend/src/domain/stock/recomputeQuantityFromEvents.js` — full
      replay of a product's event history, built on `applyStockEvent()`
      (no duplicated arithmetic). Two decisions locked in per discussion:
      (1) replay ALWAYS starts from 0, never from the current
      `Product.quantity` — an already-corrupted materialized value must
      not contaminate the reconciliation meant to fix it; the function
      signature itself only accepts an events array, with no
      initial-quantity parameter, so this can't quietly regress later.
      (2) replay preserves the SUPPLIED array order and never sorts by
      `recordedAt` or anything else — quantity is order-sensitive in a way
      cost isn't, because REMOVE clamps at zero
      (`applyStockEvent.js`/`docs/ARCHITECTURE.md`): the same three events
      in a different order produce a different final quantity (10 vs. 7 in
      the ADD-5/REMOVE-8/ADD-10 vs. ADD-10/ADD-5/REMOVE-8 example), so
      silently normalizing order would silently change the answer. This
      file also does not special-case `reversalOf`/`reversedBy` — a
      reversal event is applied as an ordinary ADD/REMOVE at its array
      position; interpreting reversal semantics is reversal.js's job, not
      this reducer's.
      (3) UPDATE after review: non-array `events` input (`null`,
      `undefined`, or any non-array) now THROWS a `TypeError` rather than
      silently being treated as an empty history. An empty array (`[]`)
      remains valid and returns 0 — but "no data provided" and "genuinely
      empty history" are different situations for a reconciliation
      mechanism, and conflating them risked hiding a repository bug behind
      a quiet 0. This matches `applyStockEvent()`'s existing strictness on
      malformed input.
      Tested: 20 test cases, 20 passing
      (`tests/domain/stock/recomputeQuantityFromEvents.test.js`) — covers
      all cases discussed: empty list, pure ADD/REMOVE sequences, decimals,
      exact-removal-to-zero, over-removal clamping mid-sequence, a
      subsequent ADD correctly starting from the clamped zero rather than
      a leaked negative, the two order-sensitivity worked examples proven
      to diverge, an explicit proof that `recordedAt` ordering is ignored
      in favor of array order, a structural check that the function has
      exactly one parameter (guards against a future regression
      reintroducing a starting-quantity parameter), determinism across
      repeated calls, non-mutation of both events and the input array, and
      `TypeError` propagation (not silent skipping) for a malformed event
      found mid-list. Full suite now 246 tests, all passing.
- [x] `frontend/src/domain/stock/reversal.js` — `createReversalEvent(originalEvent,
      appliedQuantity)` is the ONE function used by both PRD §14
      (5-second undo toast) and §15 (historical reversal from any point in
      history) — there is no separate "undo" concept in the domain; the
      difference between the two is purely *when* a UI caller invokes the
      same function, which this file has no notion of (no timer, no
      elapsed-time logic). Builds a compensating event (opposite type,
      `quantity` set to `appliedQuantity`, `reversalOf` set) plus a narrow
      patch (`{ reversedBy }`) for the original — the ONLY field ever
      added to an existing event record, mirroring the
      `ProductChangeEvent.accepted` exception already established in
      ARCHITECTURE.md. A reversal of an ADD never invents cost/
      purchaseDate even though those fields exist on ADD events in
      general, since a reversal isn't a real new purchase.
      `canBeReversed()` returns false once `reversedBy` is set, which is
      what keeps the reference graph a clean singly-linked chain rather
      than letting two competing reversals attach to one original — per
      the "reversals are themselves reversible" assumption, undoing an
      already-reversed event means reversing *the reversal*, a distinct,
      always-permitted call, not a second attempt on the original.
      BUG FOUND AND FIXED before this file was considered done: the first
      version reversed `originalEvent.quantity` directly (the *requested*
      amount). Review caught that this silently manufactures inventory
      when the original event was a clamped over-removal — quantity 5,
      REMOVE 8 → clamped to 0 → naive reversal adds back 8 → 8, a net +3
      units that were never real. `createReversalEvent()` now REQUIRES an
      explicit `appliedQuantity` parameter (the true effect captured from
      `applyStockEvent()`'s return value at the moment the original event
      was committed) and reverses that instead. Missing/invalid
      `appliedQuantity` is now a rejected input, same as any other
      malformed-input case. See `docs/ARCHITECTURE.md`, "Reversal and
      `appliedQuantity`," for the full corrected reasoning.
      Tested: 40 test cases, 40 passing (`tests/domain/stock/reversal.test.js`)
      — covers ADD↔REMOVE type-flipping, the narrow originalPatch shape,
      fresh id/recordedAt on the reversal (never copied from the
      original), the already-reversed rejection, a full second-order
      reversal chain (original → reversal₁ → reversal₂) verifying the
      pointers stay a simple chain and reversal₂ correctly points back at
      reversal₁ (not the original), an explicit check that no
      undo-vs-reversal flag exists anywhere on the produced event, and a
      dedicated "THE OVER-REMOVAL REVERSAL FIX" section directly
      reproducing the bug-report scenario end-to-end: quantity 5 → REMOVE
      8 → clamped 0 → reverse → back to EXACTLY 5, not 8 — plus a
      regression guard proving unclamped reversals still restore the
      exact original quantity, and rejection tests for a missing/zero/
      negative/non-numeric `appliedQuantity`.
      SECOND FIX after further review: `createReversalEvent()` validated
      `appliedQuantity` was positive/finite but did NOT check
      `appliedQuantity <= originalEvent.quantity` — so a buggy or
      untrusted caller could pass e.g. `appliedQuantity: 100` against an
      event that only ever requested 8, producing an oversized reversal.
      `applyStockEvent()` itself guarantees its own output never exceeds
      the requested quantity, but `reversal.js` is a separate public
      domain boundary and must not simply trust that callers upheld the
      invariant on their own. Now enforces `0 < appliedQuantity <=
      originalEvent.quantity` explicitly, with a dedicated rejection
      message. 7 new tests added covering: reject-when-greater-than
      (including a "just barely greater" decimal case), accept-when-equal
      (ordinary case), accept-when-less (clamped case), decimal boundaries
      both sides, and a test named for the exact vulnerability this closes
      (a caller claiming 100 units applied against an 8-unit event is
      rejected outright). Also confirmed, per review, that no
      `calculateAppliedQuantity()` export was ever actually added to
      `applyStockEvent.js` despite earlier summary text claiming
      otherwise — `applyStockEvent()` already returns `appliedQuantity`
      directly, so a second function computing the same thing
      independently would only create a second place for the two to
      drift; deliberately NOT adding it without a real caller.
      Full suite now 298 tests, all passing.
- [x] `frontend/src/domain/classification/lowStock.js` — `classifyStockStatus()`
      returns `'Normal' | 'Low Stock' | 'Out of Stock'` (PRD §22). Two
      rules worth flagging: (1) the threshold BOUNDARY is inclusive —
      `quantity === effectiveThreshold` is LOW, not NORMAL (a shop owner
      with a threshold of 10 wants the warning to trigger AT 10, not only
      strictly below it); (2) `lowStockDisabled` suppresses LOW but NEVER
      suppresses OUT — quantity `<= 0` is always OUT regardless of the
      disabled flag, since "I muted the low-stock nudge for this
      slow-moving item" is a different, less absolute statement than
      "there is genuinely nothing left." `resolveLowStockThreshold()`
      mirrors `marginCalculations.js`'s override-wins-else-global-default
      pattern but is kept as its own independently-named function rather
      than sharing code with `resolveMargin()`, since margin and
      stock-level configuration aren't actually related concepts despite
      the resolution shape being identical. `needsAttention()` is a small
      convenience boolean for dashboard counting (PRD §28/§29) so callers
      don't need to compare status strings directly.
      Tested: 29 test cases, 29 passing
      (`tests/domain/classification/lowStock.test.js`) — covers the PRD
      §22 worked example (default 5, override 10) in both directions
      (override raising AND lowering effective sensitivity vs. the
      global default), the OUT-overrides-disabled rule explicitly, the
      inclusive-boundary case (quantity exactly at threshold is LOW),
      decimal quantities/thresholds, and negative/non-finite/non-numeric
      quantity rejection. Full suite now 327 tests, all passing.
- [x] `frontend/src/domain/classification/classificationDeletion.js` —
      three DISTINCT fallback functions rather than one generic
      type-switched helper, matching the genuinely different semantics per
      PRD §7/§8/§10: `applyCategoryDeletionFallback` (single reference →
      `null`, displayed as "Uncategorized" by the UI layer — this file
      never writes that label string itself), `applyLocationDeletionFallback`
      and `applyTagDeletionFallback` (array references → the specific id
      filtered out, every other reference untouched, no fallback value
      substituted for tags). `findProductsUsing{Category,Location,Tag}()`
      return PRODUCTS, not reference occurrences — a product with a
      duplicated reference in its own array is still counted once.
      `previewClassificationDeletion()` is the single function a
      service/UI layer needs to build the PRD §10/§11 confirmation screen:
      returns `affectedCount`, the original `affectedProducts` (for
      display), and `updatedProducts` (what they'd look like after the
      fallback) — WITHOUT deleting, archiving, or persisting anything.
      This module has no delete-product concept at all (confirmed by a
      test that imports the module and asserts no export name matches
      delete/removeProduct), matching Build Brief §11's requirement that
      the system never cascade-deletes products without explicit,
      separate confirmation — that confirmation and any resulting
      deletion belongs entirely to the service/UI layer, not here.
      Tested: 34 test cases, 34 passing
      (`tests/domain/classification/classificationDeletion.test.js`) —
      covers all 12 cases from the pre-implementation review: each
      fallback type individually, multi-reference preservation, no-op on
      unaffected products, multi-product counting, zero-affected as a
      valid result, non-mutation of both original products and their
      arrays (including an object-identity check that an untouched
      array is literally the same reference, not just equal), rejection
      of an unknown classification type and of a missing/empty id (thrown,
      never silently guessed), confirmation that no product is physically
      removed, affectedCount always matching affectedProducts.length, and
      the duplicate-reference-doesn't-inflate-the-count case in both
      directions (counting once, and fully clearing all duplicate
      occurrences on removal rather than leaving one behind).
      Full suite now 361 tests, all passing.
- [ ] Vitest config + tests for each of the above

## Phase 1 completion gate

All ten domain files are implemented and individually tested (361 tests
across 12 files). Before Phase 2 begins, this section tracks the
cross-cutting verification pass — confirming the suite runs cleanly as a
whole, not just file-by-file — plus a short completion review, per the
decision to treat "Phase 1 done" as a gate rather than a checklist of
individually-green files.

- [x] Formal `vitest.config.js` — checked: test config currently lives as
      a `test` block inside `vite.config.js`, not a separate file. Kept as
      is rather than splitting it out — it has correctly driven all 361
      tests across 12 files throughout Phase 1 with no issues, and adding
      a separate config file with no functional difference would be
      exactly the kind of unnecessary abstraction Build Brief Rule 2 warns
      against. Revisit only if a real need arises (e.g. divergent
      frontend-build vs. test-run config needs).
- [x] Full suite run from a clean `npm install` — done with a genuinely
      clean environment (`node_modules` AND `package-lock.json` both
      removed, not just `node_modules`). Result: 361/361 passing, 12/12
      files, 3.93s. No skipped or pending tests. Vitest runs test files in
      parallel by default, so this run also incidentally confirms no
      test-order dependency exists between files.
- [x] Phase 1 completion review — re-read `docs/ARCHITECTURE.md` end to
      end against the implemented files. Verified each key documented
      decision is both present and substantively explained (not just
      mentioned once): materialized `Product.quantity` (1 dedicated
      section), `syncStatus` removed from events (7 references, every one
      correctly explaining the field's *absence*, none reintroducing it —
      checked individually), `ProductChangeEvent.accepted` conflict
      semantics (8 references), `PhotoStorage` provider abstraction (6
      references), mandatory Dexie migrations from `version(1)` (4
      references), and the `appliedQuantity` reversal split (16
      references, reflecting how much that decision evolved through
      review). No contradictions found between what the doc describes and
      what the code actually does.

**Phase 1 status: complete.** 10 domain files, 361 tests, 0 skipped, all
passing from a clean install. One deliberately-open item carries forward
into Phase 2 rather than being resolved prematurely: where `appliedQuantity`
is persisted between an event's commit and a later reversal (see below and
`docs/ARCHITECTURE.md`, "AMENDMENT... `appliedQuantity` must travel across
every persistence boundary"). Everything else —
the materialized-quantity model, the event/sync-state separation, the
metadata conflict semantics, the photo storage abstraction, the migration
mandate, and the reversal correctness fixes — is implemented, tested, and
documented consistently between code and architecture doc.

## Resolved architecture questions (formerly open, now closed in Phase 2)

- **Where does `appliedQuantity` live between commit and reversal?**
  RESOLVED, then AMENDED after further review before repository work
  began. Original decision: persist it as a commit-time column on the
  Dexie `stockEvents` table (`data/db/schema.js`), separate from the
  domain `StockEvent` shape. Review caught that this only specified the
  LOCAL persistence boundary — the sync payload and MongoDB schema were
  left unspecified, which reopens the exact inventory-inflation bug
  `appliedQuantity` exists to prevent, just relocated to "device B
  receives this event via sync and can't correctly reverse it." Corrected
  statement: `appliedQuantity` is commit-time persistence metadata that
  must travel across EVERY persistence boundary that can serve a later
  reversal — local Dexie row, sync queue payload, AND remote MongoDB
  document, all three. It remains absent from exactly one place: the
  domain `StockEvent` shape itself. Full reasoning in
  `docs/ARCHITECTURE.md` under "AMENDMENT (caught in review before
  repository implementation began)." Local round-trip verified in
  `tests/data/db/schema.test.js`; the sync-payload and MongoDB inclusion
  still need their own repository/sync tests once those layers exist (see
  2.2/2.3 below — now written as binding requirements, not suggestions).

## Phase 2 — Local persistence + minimal UI — ✅ COMPLETE

Sequencing per pre-Phase-2 discussion: persistence must be proven
trustworthy before any UI consumes it. Order: (1) Dexie schema + migration
harness, (2) repository contracts, (3) repository tests, (4) only then the
first minimal product screen. All four completed in that order; no step
was started before the previous one closed.

### 2.1 — Dexie schema + migration harness ✅

- [x] `frontend/src/data/db/schema.js` — `db.version(1)` matching
      `docs/ARCHITECTURE.md`'s documented schema, plus the two additions
      that only became concrete once real repository queries were being
      designed: `reversalOf` indexed on `stockEvents` (fast "find this
      event's reversal" lookup) and the resolved `appliedQuantity` column
      (unindexed — read alongside the row, never queried by value).
      `createDatabase()` returns a fresh, unopened Dexie instance; callers
      (repositories, tests) control when `.open()` happens.
- [x] `frontend/tests/setup/fake-indexeddb.js` + `vite.config.js`
      `setupFiles` entry — installs `fake-indexeddb/auto` globally so
      Dexie-backed tests can run under Node/Vitest. Pure domain tests are
      unaffected (they never touch IndexedDB).
- [x] `frontend/tests/data/db/schema.test.js` — the harness test
      `docs/ARCHITECTURE.md` requires before shipping the first real
      `version(1)`: confirms the DB opens, confirms `db.verno === 1`,
      confirms the exact table list matches what's documented, and does a
      representative seed-and-read round trip through EVERY table
      (products including an indexed-column query, stockEvents including
      both the `appliedQuantity` round-trip and an indexed `reversalOf`
      query, productChangeEvents, categories/locations/tags/units,
      photos as a blob-shaped record, syncQueue confirming auto-increment
      `localId` ordering and a `status` query, session as a single-row
      key/value store) plus a clean-isolation check that a fresh database
      has no leftover data between test runs.
      Tested: 14 test cases, 14 passing (`tests/data/db/schema.test.js`).
      Full suite now 375 tests (361 domain + 14 data layer), all passing,
      confirmed with zero regressions to the existing domain suite after
      adding the global `fake-indexeddb` setup file.

      Corrected mid-2.1: `vite.config.js`'s vitest `include` pattern
      originally only matched `tests/**/*.test.js`, silently excluding
      nine co-located domain test files under `src/domain/**` (278
      tests). `npm test` was reporting 97/97 green while 278 real tests
      never ran. Fixed to `{src,tests}/**/*.test.js` (later widened again
      to `.test.{js,jsx}` in 2.4 for component tests). All 375 tests
      confirmed passing once actually collected — the domain code was
      sound throughout, only the harness was blind to most of it.

### 2.2 — Repository contracts + implementation ✅

Two requirements were BINDING (not suggestions) on this milestone, per
the architecture amendment and the atomicity section in
`docs/ARCHITECTURE.md` ("Stock-event commit atomicity"):

1. Every `syncQueue` payload built for a `stockEvent` entity MUST include
   `appliedQuantity` alongside the domain event fields — never the domain
   event alone.
2. A stock-event commit (event write + product quantity update + sync
   queue entry) MUST be a single atomic Dexie transaction, not three
   independent writes, with an explicit repository test proving full
   rollback on partial failure.

Both requirements held throughout implementation; no shortcut was taken
on either.

- [x] `frontend/src/data/repositories/productRepository.js` —
      `getById`, `list`, `create`, `update`. `update(product, changeEvents)`
      accepts already-constructed `ProductChangeEvent` records from the
      service layer (repository does not diff products or decide which
      events should exist) and persists product + change events + both
      corresponding sync entries in one Dexie transaction. Repository-
      level invariant: `product.quantity` must exactly match the
      currently stored quantity, or the write is rejected — quantity
      mutation is exclusively `stockEventRepository`'s path. No `archive()`
      method: archiving is `update()` with `{ archived: true }`,
      constructed at the service layer like any other edit.
      Contract review resolved several non-obvious points before any code
      was written: `ProductChangeEvent` persistence ownership (repository,
      not a separate `productChangeEventRepository`), whether Product
      creation produces change events (no — explicit V1 scope decision,
      not a derived invariant), and critically, `clientId` semantics —
      `entityId` identifies the target entity, `clientId` identifies one
      sync mutation and must be freshly generated per `Product` upsert
      (never reused from `entityId`), while `ProductChangeEvent` inserts
      safely use `clientId === entityId` since each event is exactly one
      immutable mutation. This distinction was wrong in an earlier draft
      of `docs/ARCHITECTURE.md` (which said "products upserted by
      `clientId`") and was corrected as part of this milestone.
      Tested: 40 tests, including atomic rollback proofs (not just error
      assertions) for both `create()` and `update()`.
- [x] `frontend/src/data/repositories/classificationRepository.js` —
      `getById`, `list`, `create`, `update`, parameterized by
      `entityType` (`'category' | 'location' | 'tag' | 'unit'`), covering
      all four classification tables with one implementation since they
      share the same shape and the same deletion-fallback orchestration
      pattern already owned by `classificationDeletion.js`. `entityType`
      validated before any DB access. `isDefault` deliberately NOT
      enforced by the repository — archiving/renaming a default
      classification is allowed; any UI-level warning about that is a
      service/UI concern, not a persistence-layer rule. No `updatedAt` /
      LWW mechanism — classifications don't have one in the current
      schema, and adding one was explicitly deferred as a Phase 6
      sync-engine decision rather than expanded here.
      Tested: 38 tests, including atomic rollback proofs for both
      `create()` and `update()`.
- [x] `frontend/src/data/repositories/stockEventRepository.js` — the
      most structurally complex repository in the codebase. `getById`,
      `getByProductId`, `commit(...)`, `commitReversal(...)`. Both commit
      methods take object arguments (not positional) and receive
      `nextQuantity`/`appliedQuantity` already computed by the service via
      domain `applyStockEvent()` — the repository never calls
      `applyStockEvent()` itself. Instead it re-reads the product's
      current quantity inside the transaction and verifies it against a
      caller-supplied `expectedCurrentQuantity`, catching stale reads
      without duplicating domain math. `commit()` is a 3-table
      transaction (`stockEvents`, `products`, `syncQueue`); `commitReversal()`
      is also 3 tables but 4 logical writes (new reversal event insert,
      `reversedBy` patch on the original event via `stockEvents.put()`,
      product quantity update, two sync entries), all atomic.
      `commitReversal()` re-checks `storedOriginal.reversedBy === null`
      (strictly `null`, not `null`-or-`undefined` — corrected during
      review) and `reversalEvent.reversalOf === originalEventId` before
      writing, both inside the transaction, so a concurrent reversal
      attempt or a caller-assembled mismatch is caught rather than
      trusted. `appliedQuantity` is included in the `stockEvent` sync
      payload on every commit, per the binding requirement above.
      Tested: 44 tests, including rollback proofs at every individual
      write position in both `commit()` and `commitReversal()` (not just
      "the last write fails") and a clamped-over-removal-then-reversal
      integration test proving the reversal restores the true applied
      quantity, not the originally requested one.

### 2.3 — Repository integration review ✅

Audit-only pass confirming the three repositories above have no callers
yet and no existing code violates their contracts — expected at this
point in the build, since the service layer and all UI directories were
still `.gitkeep` placeholders. No changes required; the milestone's own
content (repository tests) had already been completed alongside 2.2
rather than as a separate step, consistent with this project's practice
of shipping tests with implementation rather than after it.

### 2.4 — First minimal product screen ✅

Product list, create product, edit product — repository-backed through a
real service layer, with domain validation
(`productValidation.js`/`productFactory.js`) remaining the sole source of
truth for what's a valid write. No mocked repository or fake data layer
anywhere in the real path.

- [x] `frontend/src/services/productService.js` — `listProducts`,
      `getProduct`, `createProduct`, `updateProduct`. Orchestrates domain
      `createProduct()`/`updateProduct()` then, for updates, diffs old vs.
      new product across the closed tracked-field set (`name`,
      `categoryId`→`'category'`, `locationIds`→`'location'`,
      `tagIds`→`'tags'`, `sellingPrice`, `archived`) to construct zero or
      more `ProductChangeEvent` records before calling
      `productRepository.update()`. No `ProductChangeEvent` factory
      exists in the domain layer (confirmed by inspection, not assumed),
      so the service constructs these inline with `generateId()` /
      `timestampNow()`. Array-valued tracked fields compared via
      `JSON.stringify` — order-sensitive, since nothing in the domain
      model or PRD establishes `locationIds`/`tagIds` as unordered sets.
      Does not import Dexie directly; receives an already-constructed
      `productRepository`.
      Tested: 16 tests against a real repository backed by
      `fake-indexeddb` (not mocked) — the service→repository→Dexie path
      is exercised for real here, including per-tracked-field event
      generation, zero-event non-tracked edits (e.g. `notes`-only), and
      confirmation that quantity cannot be changed through this path.
- [x] `frontend/src/contexts/AppContext.jsx` — composition root context.
      One `createContext`/`AppProvider`/`useAppContext`, not a DI
      framework. Services are constructed once in `main.jsx` and passed
      down; no component or page constructs its own database, repository,
      or service.
- [x] `frontend/src/main.jsx` — rewritten as the actual composition root:
      `createDatabase()` → `createProductRepository(db)` →
      `createProductService(productRepository)` → `<AppProvider>`.
- [x] `frontend/src/pages/ProductListPage.jsx` — loading / empty /
      populated states, Add Product navigation, row-tap navigation to
      edit, and a low-stock indicator that calls the existing domain
      `classifyStockStatus()`/`needsAttention()` directly — no
      low-stock logic duplicated in the component.
- [x] `frontend/src/pages/ProductFormPage.jsx` — single component for
      both create and edit, distinguished by route `:id` presence.
      Fields deliberately limited to `name` + `notes` to prove the full
      vertical slice without requiring classification pickers, photo
      upload, or pricing fields (those are later phases). Handles four
      failure modes explicitly, all corrected during review rather than
      present from the first draft: product-not-found on edit (was
      previously an infinite loading spinner if `getProduct()` resolved
      `undefined`), `getProduct()` rejection (was an unhandled rejection),
      and `createProduct()`/`updateProduct()` rejection (was also an
      unhandled rejection, and `saving` could get stuck `true`) — all now
      surfaced as local, page-scoped error states with `saving` guaranteed
      to reset on both success and failure paths.
- [x] `frontend/src/App.jsx` — minimal `react-router-dom` routing:
      `/products`, `/products/new`, `/products/:id/edit`, plus a default
      redirect. No route beyond what this slice needs.
- [x] Component testing infrastructure added: `@testing-library/react`,
      `@testing-library/jest-dom`, `jsdom`. `vite.config.js` uses
      `environmentMatchGlobs` so `src/pages/**`/`src/components/**` run
      under `jsdom` while domain/repository/service tests stay on the
      faster `node` environment — no global switch to jsdom.
      `tests/setup/jest-dom.js` is guarded on `typeof document` so it's a
      no-op under `node`, and explicitly wires `@testing-library/react`'s
      `cleanup()` via `afterEach` — required because this project doesn't
      use Vitest's `globals: true` mode, so neither jest-dom's matcher
      extension nor RTL's auto-cleanup happen for free the way they would
      under Jest defaults. The missing-cleanup gap was caught by an actual
      test failure (DOM leaking across tests in the same file) during
      this milestone, not anticipated in advance.
      Tested: `ProductListPage.test.jsx` (8 tests: loading, empty,
      populated, Add Product navigation, row navigation, list-load
      rejection, low-stock indicator present, low-stock indicator absent
      for normal stock) and `ProductFormPage.test.jsx` (9 tests: create
      rendering, valid creation, validation-error rendering, edit
      loading, valid edit, product-not-found, load rejection, create
      rejection, update rejection). `productService` is mocked at the
      `AppContext` boundary in these — the real service→repository→Dexie
      path is `productService.test.js`'s job, not these.

Full suite at Phase 2 close: **19 test files, 530 tests, 0 failures.**

## Phase 3 — Stock operations UI — ✅ COMPLETE

Smallest complete vertical slice proving real stock operations end-to-end
through the UI, preserving every Phase 2 repository contract untouched:
`stockEventRepository.js`, `productRepository.js`, `applyStockEvent.js`,
`reversal.js`, and `schema.js` were not modified anywhere in this phase.

Contract review resolved two points that were genuinely undocumented
before this phase, rather than guessed at:

1. **Reversal-after-subsequent-mutation (Option B, locked).** No existing
   domain file addressed what happens when reversing an ADD whose
   `appliedQuantity` can no longer be fully removed because later stock
   mutations have reduced current quantity below it. Resolved as: the
   reversal must be BLOCKED before commit, never silently clamped — a
   clamped reversal would produce a partial reversal while presenting it
   as a full one. Implemented with zero new domain code: once
   `createReversalEvent()` builds a reversal event, its `type` is already
   `'REMOVE'` whenever the original was an ADD, so the existing, unmodified
   `wouldOverRemove()` already answers the exact question generically
   ("would this REMOVE-typed event exceed current quantity?"). The guard
   lives entirely in `stockEventService.reverseEvent()`, called before
   `applyStockEvent()`/`commitReversal()` — same placement pattern already
   established for `canBeReversed()`'s two-layer check (service-level
   fast-fail, repository-level authoritative re-check inside the
   transaction).
2. **`wouldOverRemove()` missing-product handling.** Initially proposed to
   return `false` for a nonexistent product — rejected on review, since
   that conflates "safe to proceed" with "unknown, product doesn't exist."
   A boolean return type has no room for a third state, so this method
   throws the existing `ProductNotFoundError` (imported from
   `productRepository.js`, not a new error type) rather than silently
   reporting an operation as safe when it isn't evaluable at all.

- [x] `frontend/src/services/stockEventService.js` — `getHistory`,
      `getLatestKnownCost`, `wouldOverRemove`, `addStock`, `removeStock`,
      `reverseEvent`. Loads the current product INTERNALLY in every method
      that needs it — callers never pass a Product object. Captures
      `expectedCurrentQuantity` from that internal read and passes it
      UNCHANGED to `stockEventRepository.commit()`/`commitReversal()`,
      which remains the sole authoritative concurrency guard (this
      service's own preflight checks, like `wouldOverRemove()`, are
      explicitly documented as advisory only — time can pass between a
      preflight check and an eventual commit). Error semantics kept
      consistent with the already-established `productService.js`
      convention: domain/input validation failures and the reversal
      insufficient-stock guard return via `{ event: null, errors: [...] }`;
      repository/concurrency throws (`QuantityConsistencyError`,
      `ProductNotFoundError`, `AlreadyReversedError`,
      `StockEventNotFoundError`, `ReversalReferenceError`) are NOT caught
      here and propagate uncaught to the caller, exactly like
      `productService.js` already does for `productRepository` throws.
      `getLatestKnownCost()` is a thin wrapper around the existing
      `calculateCostProjection()` (PRD §11.1's cost-per-unit prefill) —
      no new pricing abstraction introduced.
      Tested: 21 tests against real `stockEventRepository` +
      `productRepository`, backed by `fake-indexeddb`, no mocking —
      including the two tests this phase treated as non-negotiable: a
      clamped-original reversal restoring the persisted `appliedQuantity`
      (not the originally requested `quantity` — the project's own
      documented near-miss, re-verified here at the service layer) and the
      Option B insufficient-stock block, which asserts the original event
      remains unreversed, product quantity is unchanged, no new stock
      event exists, and no new `syncQueue` entry was created for the
      blocked attempt — not merely that the call rejected.
- [x] `frontend/src/pages/ProductDetailPage.jsx` — new route `/products/:id`,
      now the Product Detail + Stock Operations page. `/products/:id/edit`
      remains exclusively for metadata editing (unchanged from Phase 2.4).
      `productService.getProduct()` and `stockEventService.getHistory()`
      are called independently, each with its own loading/error state — no
      combined `getProductDetail()` abstraction was introduced. Add Stock
      form (quantity, cost-per-unit prefilled from `getLatestKnownCost()`,
      purchase date, comment), Remove Stock form with the PRD §12
      over-removal Cancel/Continue confirmation, a stock history list
      showing each entry's comment or the literal "No justification
      provided" fallback (PRD §13, never invented), a "Reverse this
      action" control shown only when `canBeReversed()` — direct domain
      call for pure display, same convention `ProductListPage` already
      established for `classifyStockStatus()` — and a ~5-second local undo
      banner implemented as `useState` + `setTimeout` (no toast library).
      Undo and historical reversal are the SAME operation
      (`stockEventService.reverseEvent(eventId)`) — no separate undo
      service or domain path, per `reversal.js`'s own documented design.
      Corrected during review: the mount-time async loaders originally
      checked a plain closure `cancelled` flag only once, before their
      `await` began — meaningless once the call was already in flight,
      since the loader functions had no way to observe it. Fixed by
      threading an `isCancelledRef` (`{ current: boolean }`) into
      `loadProduct()`/`loadHistory()`, checked immediately before every
      state update that follows their internal `await`; the six other call
      sites (after `addStock`/`removeStock`/`reverseEvent`) call these
      loaders with no ref argument, so the guard is a no-op there,
      preserving their existing behavior exactly.
      Tested: 16 tests, `productService`/`stockEventService` mocked at the
      `AppContext` boundary — loading/error states for product and history
      independently, Add Stock submission and cost prefill, Remove Stock
      with and without the over-removal warning (including Cancel not
      calling `removeStock()`), Undo calling `reverseEvent()` with the
      just-committed event id, per-entry "Reverse this action," an
      already-reversed entry rendering no reverse control, the
      reversal-blocked error message rendering inline, and a
      `wouldOverRemove()` `ProductNotFoundError` throw surfacing as an
      inline error rather than silently proceeding as if the operation
      were safe.
- [x] `frontend/src/contexts/AppContext.jsx` — JSDoc updated;
      `frontend/src/main.jsx` — composition root now also constructs
      `stockEventRepository`/`stockEventService` and provides both
      services; `frontend/src/App.jsx` — added the `/products/:id` route;
      `frontend/src/pages/ProductListPage.jsx` — row navigation retargeted
      from `/products/:id/edit` to `/products/:id`, with its test file's
      route probe and assertion updated to match.

Two review-driven housekeeping corrections, both behavior-preserving: the
`ProductDetailPage.jsx` async-cleanup fix described above, and one
`stockEventService.test.js` rename (the stale-`expectedCurrentQuantity`
test's name previously implied the condition was triggered through the
service; it actually calls `stockEventRepository.commit()` directly with a
hand-constructed stale value, which the corrected name now states).

Full suite at Phase 3 close: **21 test files, 567 tests, 0 failures.**

## Phase 4 — Search — ✅ COMPLETE (4A/4B/4C/4D)

### 4A — Core Search

- [x] `frontend/src/domain/search/productSearch.js` (new) — pure domain
      module, no React/Dexie/browser imports. Exports `searchProducts()`
      and `isEmptyQuery()`. `SearchableProduct` shape (built by the
      service, never the domain): `{ product, name, notes, category,
      tags[], locations[] }` — transient, never persisted.
      Exact-match detection: deterministic normalized-string equality
      (trim/collapse whitespace/lowercase) across all five searchable
      fields including `notes`. Fuzzy matching: Fuse.js, weighted keys
      `{ name: 3, category: 2, tags: 2, locations: 2, notes: 1 }`,
      `ignoreLocation: true`.
- [x] `frontend/src/services/productService.js` — `searchProducts(query)`
      added: empty/whitespace query short-circuits with no repository
      calls; resolves `categoryId`/`locationIds[]`/`tagIds[]` to display
      names via `classificationRepository.list(type, { includeArchived:
      true })`; dangling references resolve to empty/omitted rather than
      throwing. `classificationRepository` made a **required** constructor
      dependency (`TypeError` if missing — no compatibility fallback).
- [x] `frontend/src/hooks/useDebouncedValue.js` (new) — generic debounce
      hook, not search-specific.
- [x] `frontend/src/pages/ProductListPage.jsx` — search input, debounced
      ~450ms, falls back to the pre-existing `listProducts()` flow
      unchanged when the query is empty.

Corrective pass (caught in review before checkpoint): exact-match
detection extended to include `notes` (an earlier draft excluded it —
wrong, since exactness and relevance-weighting are separate concerns);
removed unused `includeScore: true`; corrected the `ignoreLocation`
comment; added a dangling-location-reference test; fixed a fake-timer
cleanup leak in `useDebouncedValue.test.js` (now uses `afterEach`); added
a 449ms/450ms debounce boundary test.

### 4B — Related Results

- [x] `frontend/src/domain/search/productSearch.js` — added
      `deriveRelated()` / `buildRelatedMetadataPool()` /
      `countSharedValues()`. Relatedness is an **aggregate** metadata pool
      (category/tags/locations unioned across ALL of `matches`), not a
      per-candidate similarity score. Deterministic four-tier ranking:
      shared category (boolean priority) → shared-tag count →
      shared-location count → stable original order. `matches`/`related`
      fully disjoint. `hasExactMatch === true` or `matches.length === 0`
      → `related = []`.
- [x] `frontend/src/pages/ProductListPage.jsx` — "Related products"
      section, shown only when `!hasExactMatch && related.length > 0`,
      reusing the existing row renderer (navigation/low-stock identical).
- No second Fuse instance introduced. `productService.js` genuinely
  unchanged this phase — no service tests added, per contract.

### 4C — Search Filters

- [x] `frontend/src/services/productService.js` — added `applyFilters()`:
      ID-based (not name-based) filtering against `Product.categoryId`
      (single-select) / `locationIds` / `tagIds` (multi-select, OR within
      a group, AND across groups). Filters are applied to the active
      product list **before** the searchable projection is built and
      before Fuse runs — `productSearch.js` needed zero changes.
      `searchProductsUseCase(query, filters = {})` extended with a
      filters-only bypass (empty query + active filters) that returns the
      **same** `{ matches, related, hasExactMatch }` shape rather than a
      second result contract.
- [x] `frontend/src/pages/ProductListPage.jsx` — native `<select>`
      (category) + checkboxes (locations/tags) inside a `<fieldset>`,
      "Clear filters" button. Filter *options* load once on mount from
      `classificationRepository.list()` (defaults to
      `includeArchived: false` — no special-casing needed); selecting a
      filter never re-triggers that load (dedicated regression test).
- [x] `frontend/src/contexts/AppContext.jsx` / `frontend/src/main.jsx` —
      `classificationRepository` added to the `AppProvider` services
      shape so the page can read filter options.
- Because filters narrow the candidate set upstream of `matches`, related
  results are automatically filter-consistent too — no second filtering
  pass, confirmed by a dedicated test (a same-category product outside an
  active location filter never appears in `related`).
- `productSearch.js` confirmed byte-identical to its Phase 4B checkpoint
  throughout this phase.

Corrective note (self-caught, not a design defect): an incorrect test
assertion for the new `searchProducts(query, filters)` signature threw
before a pre-existing fake-timer test's own `vi.useRealTimers()` cleanup
ran, leaking fake timers into 18 subsequent tests in
`ProductListPage.test.jsx` and hanging their `waitFor()` calls — the same
class of bug the 4A corrective pass had already fixed once in
`useDebouncedValue.test.js`, but this file had never received the
equivalent guard. Fixed the assertion and added a file-level
`afterEach(() => vi.useRealTimers())` safety net.

### 4D — Voice Search

- [x] `frontend/src/hooks/useSpeechRecognition.js` (new) — the one place
      in the codebase that touches the Web Speech API directly. Owns
      capability detection (`window.SpeechRecognition ||
      window.webkitSpeechRecognition`), a strict `idle → listening →
      (idle | error)` lifecycle, single-utterance recognition
      (`continuous: false`, `interimResults: false`), human-readable error
      mapping (never raw browser error codes), user-stop vs.
      recognition-error disambiguation, and unmount cleanup via
      `abort()`.
- [x] `frontend/src/pages/ProductListPage.jsx` — mic button rendered only
      when `isSupported`; a final transcript calls the **same**
      `setQuery()` the text input uses — no parallel voice-query state,
      no second search pipeline. Absent entirely (not disabled) on
      unsupported browsers.
- Voice search is a pure input adapter: `productSearch.js` and
  `productService.js` both confirmed byte-identical to their prior
  checkpoints throughout this phase.
- New files use LF line endings (the project's documented target),
  diverging intentionally from the legacy CRLF convention still present
  elsewhere in the repo (flagged explicitly, not silently resolved either
  way).

Full suite at Phase 4 close: **24 test files, 689 tests, 0 failures.**

## Phase 5 — Backend (Express + MongoDB + auth) — ✅ COMPLETE (5A–5G)

### 5A — Backend Foundation ✅ COMPLETE

Files:
- `backend/src/config/env.js` (new) — required-variable presence
  validation (`validateEnv()`) + typed config loading (`loadConfig()`).
  Fails loud (`process.exit(1)`) at startup if any of `MONGODB_URI`,
  `JWT_ACCESS_SECRET`, `JWT_ACCESS_EXPIRES_IN`,
  `REFRESH_TOKEN_EXPIRES_IN_DAYS`, `SEED_USERNAME`, `SEED_PASSWORD`,
  `CORS_ORIGIN` is missing or blank, rather than discovering a missing
  secret on the first request that needs it.
- `backend/src/config/db.js` (new) — Mongoose connection lifecycle
  (`connectDb`, `disconnectDb`, `connectionState`). Does not itself
  enforce replica-set topology — that failure surfaces later, at the
  first stock-event transaction attempt (Phase 5E) — but the requirement
  is documented explicitly in `backend/README.md`. **Bug found and fixed
  during this slice, via actually running the code, not just reading
  it:** an unreachable `MONGODB_URI` hung for 25+ seconds with no error
  surfaced at all (Mongoose's own default `serverSelectionTimeoutMS` is
  30s, and observed behavior exceeded even that in this environment) —
  directly contradicting this phase's "fail loud at startup" principle.
  Fixed by explicitly setting `serverSelectionTimeoutMS: 10000` (default,
  overridable) in `connectDb()`; re-verified `server.js` now exits(1)
  with a clear message in ~10s against a genuinely unreachable host.
- `backend/src/middleware/AppError.js` (new) — the locked nine-code error
  vocabulary (`VALIDATION_ERROR`, `UNAUTHORIZED`, `FORBIDDEN`,
  `NOT_FOUND`, `CONFLICT`, `QUANTITY_CONSISTENCY_CONFLICT`,
  `ALREADY_REVERSED`, `DUPLICATE_ENTITY`, `INTERNAL_ERROR`) as a frozen
  object + an `AppError` class that throws if constructed with a code
  outside that set.
- `backend/src/middleware/errorHandler.js` (new) — centralized Express
  error middleware producing the single `{ error: { code, message } }`
  response shape on every endpoint. Non-`AppError` exceptions are logged
  server-side in full but reported to the client as a generic
  `INTERNAL_ERROR` — the real exception text/stack is never sent in a
  response body.
- `backend/src/app.js` (new) — Express app assembly (`createApp()`),
  deliberately separate from `server.js` so tests can exercise real
  routes/middleware via `supertest` without binding a port or requiring
  a live MongoDB connection. Includes `GET /api/health` (no auth;
  reports HTTP-server-up and Mongo-connection-state as two separate
  facts, never collapsed into one boolean, so a disconnected DB doesn't
  itself fail the health check).
- `backend/server.js` (rewritten) — real boot entrypoint: load/validate
  env → connect to MongoDB → build the app → listen. Domain routers are
  not mounted yet (added incrementally from 5B onward).
- `backend/tests/config/env.test.js`, `tests/config/db.test.js`,
  `tests/middleware/AppError.test.js`, `tests/app.test.js` (new) — 25
  tests total, all Mongo-free (or Mongo-connection-failure-only, which
  needs no real MongoDB instance), all **genuinely executed** in this
  session via `node --test`.
- `backend/tests/helpers/testDb.js` (new) — shared `MongoMemoryReplSet`
  connect/clear/disconnect helper for every Mongo-dependent test from
  Phase 5C onward. **Written but not yet executed successfully** — see
  the sandbox note below.
- `backend/README.md` (new) — documents the MongoDB replica-set
  requirement for local dev (transactions cannot run against a
  standalone `mongod`), the Atlas production target, and the test
  strategy.
- `backend/package.json` — added `mongodb-memory-server` and `supertest`
  as dev dependencies. **Fixed a genuine pre-existing defect**: the
  declared `"test": "node --test tests/"` script fails outright
  (`MODULE_NOT_FOUND`) on this Node version when given a bare directory
  path — reproduced and confirmed before changing it. Fixed to
  `"test": "node --test"` (Node's own documented default recursive
  discovery), verified working.

**Sandbox network limitation (flagged explicitly, not silently routed
around):** this development sandbox's outbound network allowlist does
not include `fastdl.mongodb.org`, which `mongodb-memory-server` needs to
download its MongoDB binary. Confirmed via a direct smoke test
(`DownloadError`, HTTP 403) before writing any Mongo-dependent code, and
confirmed again against the actual `tests/helpers/testDb.js` module.
**Every test written in this Phase 5A slice that requires a MongoDB
connection has NOT been executed in this session** — only the tests that
need no real MongoDB instance (env validation, database-connection-
failure behavior, AppError, app.js/health/error-handling/CORS via
supertest) have a genuine, verified pass in this environment.
Anything from Phase 5C onward that needs `MongoMemoryReplSet` must be run
for real (locally, or in an environment with the necessary network
access) before its completion gate can be honestly claimed as passing —
this is a standing caveat for the rest of Phase 5, not just this slice.

Test count this slice: **37/37 passing (no real MongoDB instance
required)**; backend total test files: 4 (`env.test.js`, `db.test.js`,
`AppError.test.js`, `app.test.js`) + 1 unexecuted helper module
(`testDb.js`, no test file of its own yet — it's consumed by future test
files, not tested standalone).

#### 5A corrective pass (post-review)

Three issues raised in review, all addressed:

1. **Real bug fixed:** `AppError`'s vocabulary check used `code in
   ERROR_CODES`, which follows the prototype chain — `new
   AppError('toString', ...)` incorrectly passed validation (since
   `'toString' in {}` is `true` via `Object.prototype`), later producing
   `status: undefined`. Fixed to `Object.hasOwn(ERROR_CODES, code)` (an
   own-property check). Verified the fix is meaningful, not decorative,
   by confirming the new regression test genuinely fails against the old
   `in`-based code before the fix and passes after it.
2. **Validation gap closed:** `validateEnv()` previously only checked
   *presence* for `REFRESH_TOKEN_EXPIRES_IN_DAYS`/`PORT`, so values like
   `banana`, `0`, or `-90` passed validation and silently became `NaN`
   or an invalid value downstream. `validateEnv()` now also validates
   `REFRESH_TOKEN_EXPIRES_IN_DAYS` as finite + positive, and `PORT` (when
   present — it remains optional) as a finite positive integer, returning
   a new `invalid: string[]` array alongside `missing: string[]`.
   `loadConfig()`'s failure message now reports both missing and invalid
   variables together.
3. **Documentation inconsistency corrected:** this section previously
   stated "23 Mongo-free tests" in one place and "25/25 passing" in
   another — a genuine contradiction, not just a stale number. Both are
   now correctly reconciled to **37**, the true post-corrective-pass
   count.

Corrective-pass diff scope: `src/middleware/AppError.js`,
`src/config/env.js`, `tests/middleware/AppError.test.js`,
`tests/config/env.test.js`, this `PROGRESS.md` section. **No other
Phase 5A file changed. No frontend file changed. No Phase 5B work
started.** Full backend suite re-run: 37/37 passing. Frontend suite
re-run: 689/689 passing, unaffected. `MongoMemoryReplSet`
sandbox-network caveat is unchanged and still applies.
### 5B — Authentication ✅ COMPLETE AND FULLY VERIFIED

Files:
- `backend/src/models/User.js` (new) — `User` Mongoose model. **`_id`
  strategy verified against `ARCHITECTURE.md` before implementing, not
  assumed** (a correction made after initial review): standard MongoDB
  `ObjectId`, not the `entityId`-as-`_id` convention every other
  collection uses — that convention is stated in `ARCHITECTURE.md`'s
  MongoDB schema section as serving sync/dedup for client-originated
  entities, and `User` is server-created via the seed script only, never
  synced, never referenced by `entityId`. Located by unique `username`
  instead. `refreshTokens[]`: `{ tokenHash, deviceLabel, createdAt,
  expiresAt, revoked }` — `tokenHash` is SHA-256 (not bcrypt — bcrypt's
  cost is right for a low-entropy password, wrong for an
  already-high-entropy random token), `expiresAt` explicit per-entry
  (opaque tokens aren't self-describing like a JWT). Exports
  `toDeviceLabel()`, a pure helper bounding a raw `User-Agent` header to
  200 chars with a fallback for missing/empty headers.
- `backend/src/services/tokenService.js` (new) — pure token mechanics:
  `generateRefreshToken()` (256-bit random, hex), `hashRefreshToken()`
  (SHA-256), `computeRefreshTokenExpiry()`, `signAccessToken()`/
  `verifyAccessToken()` (JWT, minimal `{ sub }` payload only — no
  username/role claims, since there's exactly one user and no roles).
- `backend/src/services/authService.js` (new) — `login`, `refresh`,
  `logout`, `changePassword`. Key behaviors:
  - **Login**: bcrypt-compares against a dummy hash even for an unknown
    username, so "unknown username" and "wrong password" have a similar
    timing profile; returns the identical `AppError` for both (no
    username enumeration).
  - **Refresh rotation — locked lifecycle**: the OLD token entry is
    **removed outright**, not revoked-and-kept (no growing graveyard).
    **Concurrency contract**: two concurrent `refresh()` calls presenting
    the same old token — exactly one succeeds, the other gets 401. This
    falls directly out of `findOneAndUpdate()`'s filter including the
    exact `tokenHash` being consumed: MongoDB serializes writes to the
    same document, so the losing concurrent request's identical filter
    no longer matches after the winner's `$pull` commits, and
    `findOneAndUpdate` returns `null` for it — no separate locking
    primitive needed. (Verified by careful reasoning about MongoDB's
    single-document write serialization guarantees; **not yet verified
    by actually running the concurrency test** — see the sandbox caveat
    below.)
  - **Logout**: no access token required (locked, reversing my own
    initial proposal after review). Idempotent — always `200 { success:
    true }`, whether the token existed, was already revoked, or expired;
    never an oracle for token validity.
  - **Password change**: verifies `currentPassword`, updates the hash
    AND clears `refreshTokens` to `[]` in one `$set` update — no
    observable window where the password changed but old sessions
    remain valid. Issues no replacement tokens; the user must log in
    again, including on the device that made the request.
- `backend/src/middleware/requireAuth.js` (new) — stateless access-token
  verification middleware; attaches `req.user = { id }`; never logs the
  Authorization header or token, on success or failure.
- `backend/src/middleware/authRateLimiter.js` (new) — isolated
  `express-rate-limit` config (10 requests / 15 minutes / IP — an
  explicitly-flagged reasonable default, not a researched number),
  applied to `/login` and `/refresh` only, not `/logout` or `/password`.
- `backend/src/controllers/authController.js` (new) — thin
  request/response wrappers; input presence/type validation happens here
  (and correctly throws before ever touching `authService`/Mongo for a
  malformed request — confirmed by the fast, Mongo-free validation
  tests).
- `backend/src/routes/authRoutes.js` (new) — `POST /login`, `POST
  /refresh` (both rate-limited), `POST /logout` (not rate-limited, no
  auth required), `PATCH /password` (behind `requireAuth`, not
  rate-limited — different abuse profile per the locked contract).
- `backend/src/app.js` — extended to build `authService` and mount
  `createAuthRouter()` at `/api/auth`; `createApp()`'s options now
  include the JWT/refresh-token config, all still flowing in as explicit
  parameters (no direct `process.env` reads inside `app.js`, consistent
  with `config/env.js`'s testability design).
- `backend/server.js` — passes the new JWT/refresh-token config through
  to `createApp()`.
- `backend/tests/models/User.test.js`, `tests/services/tokenService.test.js`,
  `tests/middleware/requireAuth.test.js`, `tests/authRoutes.test.js` (new)
  — all Mongo-free, all **genuinely executed**.
- `backend/tests/services/authService.test.js` (new) — the real
  login/refresh/logout/password-change behavior, **including the
  critical concurrent-refresh test**. Mongo-dependent; **written but
  NOT executed in this session** — confirmed to parse and import
  correctly, and confirmed to fail at exactly the expected point
  (`MongoMemoryReplSet` binary download) when actually run, not at any
  earlier syntax/logic error.

**Real bug found and fixed during this slice, via actually running the
Mongo-free route tests, not just reading them:** the newly-added
Mongo-free `authRoutes.test.js` tests were each taking 10+ seconds
(correctly passing, but for the wrong reason) because Mongoose's default
command buffering waited its full timeout before erroring, since that
test file never calls `connectDb()` (deliberately — it only exercises
validation-before-any-DB-call paths and 401 behavior). Fixed by setting
`mongoose.set('bufferCommands', false)` at the top of that specific test
file, mirroring the same fail-fast principle `config/db.js`'s
`connectDb()` already applies for the real connected case. Full suite
time for the Mongo-free tests dropped from ~30s to ~600ms for the
affected file, with identical pass/fail outcomes — confirming the slowness
was pure overhead, not a hidden correctness dependency on the delay.

**Sandbox test-run finding (new since 5A, worth stating precisely):**
running the full suite via plain `node --test`/`npm test` in this
sandbox now correctly **exits 1** (not a false green), because
`authService.test.js`'s `before(connectTestDb)` hook hangs attempting
the `MongoMemoryReplSet` binary download, times out, and Node's test
runner correctly marks every test in that file as `cancelledByParent` —
accurate, honest reporting of a genuinely blocked dependency, not a
bug to suppress. **The trustworthy signal in this sandbox is obtained by
running every test file except `tests/services/authService.test.js`**:
confirmed **74/74 passing, 0 cancelled, ~2.5s**, by temporarily removing
that one file from discovery and restoring it immediately after.
`authService.test.js` itself (18 tests, including the concurrent-refresh
test) needs to be run for real, outside this sandbox, before Phase 5B's
completion gate can be honestly claimed as fully passing — the same
standing caveat as 5A, now applying to a second file.

Test count this slice: **74 new/updated Mongo-free tests passing**
(6 User/toDeviceLabel + 13 tokenService + 7 requireAuth + 11 authRoutes,
plus pre-existing 5A tests re-confirmed) **+ 18 Mongo-dependent tests in
authService.test.js, written but unverified in this sandbox.** Frontend:
689/689, unaffected.

#### 5B corrective pass (post-review)

Two required fixes and two recommended corrections, all addressed:

1. **Required fix — refresh rotation made genuinely atomic.** The
   original implementation performed `findOneAndUpdate()` with `$pull`
   followed by a *separate* `updateOne()` with `$push` — two round
   trips, correctly preventing double-consumption of the old token (the
   `$pull`'s match/no-match outcome was already race-safe), but leaving
   a real window where the old token was gone and the new one wasn't
   yet persisted. **Fixed** by replacing both calls with a single
   `findOneAndUpdate()` using a MongoDB aggregation-pipeline update
   (`$set` with `$filter` + `$concatArrays`, computed in one expression)
   — the entire remove-old/add-new state transition now happens in
   exactly one atomic document write. The query filter (matching only a
   still-present, non-revoked, unexpired token) continues to provide the
   same concurrency guarantee as before, now correctly backing a
   genuinely atomic operation rather than the first half of a two-step
   one. The existing concurrent-refresh test in `authService.test.js`
   is unchanged in intent (two concurrent calls, same old token, exactly
   one succeeds) and still the anchor test for this behavior — still
   unverified in this sandbox for the same standing reason.
2. **Required fix — seed workflow implemented.**
   `backend/src/scripts/seed.js` (new) + `npm run seed` (new
   `package.json` script). Split into `seedUser()` (testable core logic,
   takes explicit `{ username, password }`, requires an already-active
   Mongoose connection, never calls `process.exit`) and a CLI entrypoint
   wrapper (loads real config via `loadConfig()`, connects/disconnects,
   translates outcomes to process exit codes) — the same separation
   already established by `config/env.js`'s `validateEnv()`/
   `loadConfig()` split, for the identical reason: core logic needs to
   be unit-testable without killing the test process. Idempotent:
   returns `{ created: false, ... }` and does nothing if the username
   already exists; never resets an existing password on re-run; never
   creates a duplicate. `backend/tests/scripts/seed.test.js` (new, 5
   tests) — Mongo-dependent, same standing sandbox caveat as
   `authService.test.js`, confirmed to parse/import correctly and fail
   at exactly the expected binary-download point when actually run.
3. **Recommended correction — rate-limit error code.** `AppError`'s
   locked vocabulary extended from 9 to **10** codes: added
   `RATE_LIMITED` (429), previously the rate limiter incorrectly reused
   `VALIDATION_ERROR` (400) for a 429 response — a genuine mislabeling,
   not a style preference, since a rate-limited request's body may be
   perfectly well-formed. `authRateLimiter.js` updated to use the new
   code; `AppError.test.js` updated for the vocabulary-size and
   status-mapping assertions; a new Mongo-free test in
   `authRoutes.test.js` genuinely exceeds the configured limit (11
   sequential requests against one shared app instance, since
   `express-rate-limit`'s counter is per-instance) and confirms both the
   `429` status and the `RATE_LIMITED` code — **executed, passing**.
4. **Recommended correction — narrowed the logout query.**
   `authService.js`'s `logout()` previously used `User.updateOne({},
   ...)`, matching the collection's first document unconditionally —
   harmless today (exactly one seeded user) but an imprecise query that
   only happened to work by coincidence, not something to leave as
   "fine for now." Narrowed to `User.updateOne({ 'refreshTokens.tokenHash':
   tokenHash }, ...)`. Idempotent/non-oracle logout behavior is
   unaffected — a `$pull` against no matching document remains a
   harmless no-op, and the caller still always receives `{ success: true
   }`.
5. **Checked, not changed** — `backend/.env.example` was verified to
   already document every variable in `env.js`'s `REQUIRED_VARS` list
   (cross-checked field-by-field), with sensible section comments; `.env`
   is confirmed gitignored at the repo root (`*.env` with an explicit
   `!*.env.example` exception). No edit was needed; reporting this as
   verified-and-already-satisfied rather than making an unnecessary
   change.

Corrective-pass diff scope: `src/services/authService.js` (rotation +
logout), `src/middleware/AppError.js` (new code), `src/middleware/
authRateLimiter.js` (code fix), `src/scripts/seed.js` (new), `package.json`
(new `seed` script), `tests/middleware/AppError.test.js` (updated),
`tests/authRoutes.test.js` (new rate-limit test), `tests/scripts/
seed.test.js` (new). **No other file changed. No frontend file changed.
No Phase 5C work started.**

Re-run after the corrective pass: Mongo-free suite (isolating the two
Mongo-dependent files the same way as before) — **75/75 passing, 0
cancelled, ~2.5s.** Frontend: 689/689, unaffected. The two Mongo-dependent
files (`authService.test.js`, now 18 tests; `seed.test.js`, new, 5 tests)
remained confirmed-to-parse-and-fail-at-the-expected-point only at that
point — see the full local verification below, which resolves this.

#### Full local verification (outside the sandbox) — ✅ CONFIRMED GREEN

Run by the project owner on their own machine, with real network access
to `fastdl.mongodb.org` (which this development sandbox cannot reach —
see the standing limitation noted throughout this Phase 5B entry).

**Result: 103 tests, 26 suites, 103 pass, 0 fail, 0 cancelled, 0
skipped.** This is the first time the complete backend suite — including
every `MongoMemoryReplSet`-dependent test — has actually executed
end-to-end. It genuinely, not just by careful reasoning, confirms:

- The atomic refresh-rotation rewrite (single `findOneAndUpdate()` with
  an aggregation-pipeline `$set`/`$filter`/`$concatArrays` update) behaves
  correctly against a real MongoDB replica set.
- **The concurrent-refresh test passes**: two simultaneous `refresh()`
  calls presenting the same old token — exactly one succeeds, the other
  receives 401 — the single most important test in this phase, now
  observed passing, not just argued through in code comments.
- `seedUser()`'s idempotency (no duplicate creation, no password reset on
  re-run) holds against real persistence.
- Every other Mongo-dependent case in `authService.test.js` (login,
  logout, password change, session-invalidation-on-password-change, all
  the failure-path rejections) passes against real data.

The standing "written but unverified in this sandbox" caveat that has
applied to Mongo-dependent tests since Phase 5A is now **resolved for
every test that exists as of the end of Phase 5B**. It will still apply
to any *new* Mongo-dependent tests written in Phase 5C onward, in this
same development sandbox, until they are likewise confirmed on a machine
with real network access — this is a per-slice caveat, not a one-time
gap that stays permanently closed.

**A genuine file-delivery gap was found and fixed along the way, worth
recording:** the output-delivery process during this phase only included
files with *new* changes in each specific pass (5A, 5B, 5B-corrective),
rather than the complete current state of `backend/` — so `app.js`
(which received its auth-router-mounting edit during the original 5B
pass, not the corrective pass) and `models/User.js` and
`services/tokenService.js` were never actually re-delivered after their
initial inclusion, and did not make it into the committed local
repository. This surfaced as `ERR_MODULE_NOT_FOUND` and every auth route
404ing locally, despite the sandbox's own copy being correct throughout
— confirmed by inspection before any fix was made, per the instruction
not to modify tests or re-architect anything to chase the symptom.
Resolved by delivering the complete, current `backend/src/` and
`backend/tests/` file sets in one batch rather than an incremental diff.
**Going forward, output batches for this project should default to the
complete current file set for any directory touched, not an
incremental-changes-only list**, to avoid this class of gap recurring in
Phase 5C.

### 5C — Classification Persistence — ✅ COMPLETE AND FULLY VERIFIED

Implements server-side CRUD + archive for `Category`/`Location`/`Tag`/`Unit`,
per the authorized Phase 5C contract (four explicit public resource paths,
shared internal model/service/controller/router infrastructure, no
`/api/classifications/:type` generic endpoint).

**Files added:**
- `src/models/classificationModel.js` — one schema factory producing four
  separate Mongoose models/collections (`Category`/`categories`,
  `Location`/`locations`, `Tag`/`tags`, `Unit`/`units`), all sharing the
  identical persisted shape (`_id: String`, `ownerId`, `name`, `archived`,
  `isDefault`, `updatedAt`) and the `{ ownerId: 1, archived: 1 }` index.
- `src/services/classificationService.js` — the real logic, shared across
  all four resources via one factory bound to a model. Owns: ownership
  scoping on every query/write; the locked URL-vs-body `id` identity rule
  (body `id` absent or matching the URL → allowed; mismatched → rejected
  with `VALIDATION_ERROR`); server-set `ownerId`/`updatedAt` on every
  write, never client-controlled; field validation (`name` trimmed
  non-empty string, `archived`/`isDefault` boolean if present) — capped
  deliberately to what the authorization specified, nothing added
  speculatively.
- `src/controllers/classificationController.js` — thin request/response
  wrapper, mirrors `authController.js`'s style.
- `src/routes/classificationRouterFactory.js` (shared `GET /` + `PUT /:id`
  wiring behind `requireAuth`) plus four explicit routers
  (`categoryRoutes.js`, `locationRoutes.js`, `tagRoutes.js`,
  `unitRoutes.js`) — each a few lines binding the shared factory to one
  model, keeping the four public paths explicit while not duplicating the
  actual routing logic four times.
- `src/app.js` — mounts the four routers at `/api/categories`,
  `/api/locations`, `/api/tags`, `/api/units`, before `notFoundHandler`/
  `errorHandler`.
- `tests/categoryRoutes.test.js`, `tests/locationRoutes.test.js`,
  `tests/tagRoutes.test.js`, `tests/unitRoutes.test.js` — 21 tests each
  (84 total), `node --test` + `MongoMemoryReplSet` + `supertest`, covering
  every case in the Phase 5C authorization's Listing/Upsert/Validation/
  Ownership sections. **Placed flat in `tests/`, not under a `tests/
  routes/` subdirectory** — see the file-placement note below; this
  matches the one existing precedent (`authRoutes.test.js`) rather than
  inventing a new nesting convention for router tests specifically.

### The cross-owner upsert collision — the one genuinely tricky part of this slice

Flagged during review as the place a naively-written `findOneAndUpdate(...,
{ upsert: true })` could quietly do the wrong thing: if the update filter
matches on `_id` alone, an attacker/bug submitting another owner's existing
`entityId` would silently overwrite that owner's document.

**Resolution:** the filter matches on `{ _id: urlId, ownerId }` together,
never `_id` alone. If `urlId` already exists under a *different* owner,
this filter matches nothing — so Mongo's upsert attempts an **insert**
with that `_id`, which collides with the existing document and throws a
duplicate-key error (code `11000`) rather than silently overwriting or
silently no-oping. `classificationService.js` catches that specific error
and translates it into an explicit `CONFLICT` (409). Tests prove: (a) the
victim's document is unchanged, (b) exactly one document exists for that
`_id` afterward (`countDocuments === 1`, added during review — the
original test only checked the *content* was unchanged, not that no
second document existed), and (c) two owners choosing two genuinely
*different* ids never interfere with each other (a test that was
initially titled as if it proved same-id coexistence across owners — it
did not, and could not, since `_id` is a globally unique Mongo primary
key; caught in review and renamed/re-commented rather than left
misleading).

### A test that was written, then disproven, then removed — worth recording

A test asserting that a bare JSON primitive body (e.g. a raw string) would
reach `classificationService` and fail with `VALIDATION_ERROR` was added
during the review-response pass, based on reasoning about the code rather
than observing the real pipeline. When actually run against the real
Express app, `express.json()`'s default `strict: true` mode rejects a
bare JSON primitive **at the body-parser layer**, before Express routing
— the real observed response was `500 INTERNAL_ERROR`, not `400
VALIDATION_ERROR`, and the request never reached the service at all. The
test was deleted rather than "fixed" to match the wrong behavior; its one
legitimate assertion (error-message consistency) was merged into the
adjacent array-payload test, which **does** verifiably reach the service
(confirmed by direct execution, not inference). The
`classificationService.js` code change that motivated the deleted test
(not coercing non-object payloads to `{}` before validating) was kept —
it's still correct for the service's own internal consistency and for any
future non-HTTP caller — but its comment was corrected to state plainly
that a bare-primitive HTTP request can't reach this path today, rather
than implying it could.

### File-placement correction: flat `tests/`, not `tests/routes/`

The four test files were initially delivered under a `tests/routes/`
subdirectory, invented without checking the actual existing convention
first. The only real precedent — `src/routes/authRoutes.js` →
`tests/authRoutes.test.js` — places router-level tests **flat**, not
mirrored under a `tests/<subdir>/` structure the way `config/`,
`middleware/`, `models/`, `services/`, and `scripts/` are. This surfaced
as import-path failures (`../helpers/testDb.js` etc. resolved from the
wrong depth) when the project owner ran the suite locally. Fixed by
deleting `tests/routes/` and placing the four files flat in `tests/`,
with imports corrected to match (`./helpers/testDb.js`, `../src/app.js`,
etc.) — decided by checking the one real existing precedent rather than
guessing, and confirmed by an actual local run reaching the `before()`
hook (only stopping at the expected Mongo-binary-download point) rather
than failing on `ERR_MODULE_NOT_FOUND` as it had before the fix.

### Full local verification (outside the sandbox) — ✅ CONFIRMED GREEN

Run by the project owner on their own machine, with real network access to
`fastdl.mongodb.org`. **All backend tests pass**, including all 84 new
Phase 5C classification tests — this is the first real, not just
reasoned-through, confirmation of the cross-owner collision handling, the
identity-rule enforcement, and the upsert idempotency behavior against a
genuine MongoDB replica set.

Mongo-free baseline (confirmable in-sandbox throughout this phase, and
reconfirmed after every edit): **75/75 passing, unaffected.** Frontend:
**689/689, unaffected** — Phase 5C touched no frontend files.

The standing "written but unverified in this sandbox" caveat is now
resolved for every test that exists as of the end of Phase 5C. Per the
Phase 5B entry's own note, this is a per-slice caveat — it will apply
again to whatever new Mongo-dependent tests Phase 5D writes, until those
are likewise confirmed for real.

### 5D — Product Persistence — ✅ COMPLETE AND FULLY VERIFIED

Server-side CRUD for `Product`, scoped deliberately narrower than the
original phase sketch after a mid-implementation architectural correction
(see below).

**The scope correction, worth recording in full because it's the most
important thing about this phase:** the first draft of 5D implemented
Product persistence AND server-side generation of `ProductChangeEvent`s
via a diff between the incoming payload and the previously stored
document, committed together in one transaction. This was **reverted
before completion** once review established that `ProductChangeEvent.id`
is client-generated (same `entityId`-as-`_id` convention as everything
else in this project) and that the client's own `productService.js`
already constructs fully-formed `ProductChangeEvent` objects, as a
**separate sync operation** (`entityType: 'productChangeEvent'`, distinct
from `entityType: 'product'`), before either ever reaches the server. A
server that independently diffs and invents its own change events would
create a second, competing authority for the exact historical record the
client already owns — precisely the category of mistake this project's
`entityId`/`clientId` philosophy exists to prevent. The unfinished
diffing code was discarded outright, not patched into correctness.
**ProductChangeEvent persistence is deferred to its own later slice**
(renumbered 5F in the revised roadmap below) that will accept
already-constructed event payloads with their client-assigned identity
preserved, not synthesize new ones.

**Files:**
- `src/models/productModel.js` — `entityId`-as-`_id`, mirrors
  `productFactory.js`'s field shape plus server-owned `ownerId`/
  `updatedAt`. `quantity` is persisted (it's the materialized value) but
  is never settable through this endpoint — see below.
- `src/services/productService.js` — the quantity-rejection invariant
  (`quantity` in the payload, under any value including `0`/`null`,
  checked by property presence via `Object.hasOwn()`, not truthiness →
  `VALIDATION_ERROR`, new products default to `quantity: 0` server-side)
  and the changeEvents-rejection invariant (a `changeEvents` key in the
  payload, including an empty array, → `VALIDATION_ERROR`) — both added
  as explicit, tested guards, not just comments, after review pointed
  out the first delivery only documented the changeEvents boundary
  without actually enforcing it. Identity validation (PRD §4.1: name or
  photoRef required) is checked against the **effective post-patch
  state** (existing + payload merged), not the payload in isolation, so
  a photoRef-only update to an already-named product isn't wrongly
  rejected. Same `{_id, ownerId}` cross-owner-collision → `CONFLICT`
  pattern as `classificationService.js`. Single-document upsert, no
  session/transaction — correctly, since there's no second collection to
  coordinate with once `ProductChangeEvent` was removed from scope.
- `src/controllers/productController.js`, `src/routes/productRoutes.js`
  — thin, matching the established pattern.
- `tests/productRoutes.test.js` — 48 tests: listing, creation, the
  quantity invariant (including presence-not-truthiness for
  `quantity: 0`/`null`, and an update-time rejection verified to cause
  no partial write), the changeEvents invariant (create, update, and an
  empty array specifically — proving presence-not-emptiness — plus a
  test confirming a rejected multi-field update leaves every field
  untouched, not just the one the illegal payload happened to mention),
  patch semantics, identity validation on partial updates, field
  validation, ownership isolation, and two explicit assertions that
  `productChangeEvents` stays empty across both creation and updates to
  tracked-looking fields.

**Verified locally by the project owner, full backend suite passing.**
Mongo-free baseline held at 75/75 throughout; frontend untouched.

**Endpoints:** `GET /api/products` (`?includeArchived=true`),
`PUT /api/products/:id`. No `GET /:id`, no `DELETE` — archive-only, same
as classifications.

---

### 5E — Stock Events and Controlled Quantity Mutation — ✅ COMPLETE AND FULLY VERIFIED

Implements the **only legitimate backend path for changing
`Product.quantity`**. `PUT /api/products/:id` (Phase 5D) permanently
rejects `quantity` in its payload; this phase is where that authority
actually lives.

**Investigation-first discipline, per the phase's own instruction:** Pass
1 was investigation-only (no code), inspecting `stockEventFactory.js`,
`applyStockEvent.js`, `reversal.js`, `stockEventRepository.js`'s commit
transaction, and `ARCHITECTURE.md`'s sync/idempotency sections before any
contract was proposed. This surfaced a real architectural tension worth
recording: the client's own sync queue emits a `stockEvent` insert AND a
*separate* `product` upsert (with the resulting quantity, under a fresh
`clientId`) as two independent sync operations. Locked resolution: the
server computes quantity itself, authoritatively, mirroring
`applyStockEvent()` — it does not trust a client-supplied quantity via
any path, including a `product` sync entry. Reconciling the client's
separately-queued `product` quantity upsert against this authoritative
server-computed value is explicitly a **Phase 6 sync-contract concern**,
not weakened into this phase.

**Locked transaction ordering** (`stockEventService.js`'s `processEvent()`,
one Mongoose session per request):

```
1. idempotency check       -- existing StockEvent for {_id, ownerId}?
                               YES -> return immediately, no mutation.
2. load owned Product      -- {_id: productId, ownerId}. Missing -> NOT_FOUND.
3. expectedCurrentQuantity check -- mismatch -> QUANTITY_CONSISTENCY_CONFLICT.
4. reversal validation, if reversalOf present (see below)
5. compute appliedQuantity + nextQuantity (mirrors applyStockEvent.js exactly)
6. insert StockEvent
7. update Product.quantity  -- matchedCount checked explicitly
8. if reversal, patch original.reversedBy -- matchedCount checked explicitly
```

**Why idempotency runs first, before the concurrency check — the
retry-breaking bug this ordering exists to prevent:** a successful
request advances `product.quantity` away from whatever
`expectedCurrentQuantity` the client sent. If the client's response is
lost and it retries with the same event id and the now-stale
`expectedCurrentQuantity`, checking concurrency before idempotency would
reject a request whose effects already fully committed — punishing
exactly the retry behavior a reliable client is supposed to perform.
Explicitly tested: a retry carrying its original `expectedCurrentQuantity`
against a product whose real quantity has already moved succeeds as a
no-op, not a `409`.

**Reversal validation — three separate invariants, two of them added
during a second review pass after the first delivery only implemented
one:**
1. **Quantity equals the original's stored `appliedQuantity`** — server-
   derived authority, not trusted from the client. This is what prevents
   a reversal from restoring the *originally requested* quantity of an
   over-removal instead of what actually applied (e.g. `REMOVE 10` on a
   stock of `4` clamps to `appliedQuantity: 4`; a reversal claiming
   `quantity: 10` would manufacture 6 units of inventory that were never
   actually removed — rejected with `VALIDATION_ERROR`).
2. **Opposite event type** (added after review) — reversing an `ADD`
   must submit `REMOVE` and vice versa. Quantity-matching alone is not
   sufficient: a same-type "reversal" with a matching quantity would
   silently *double* the original movement instead of undoing it. This
   was the more dangerous of the two gaps found in review, since it
   directly manufactures/destroys inventory rather than merely
   misattributing it.
3. **Same product as the original event** (added after review) — a
   reversal targeting a different product than the event it claims to
   reverse would mutate the wrong product's inventory while marking the
   unrelated original as reversed, corrupting the historical relationship
   between the two events.

**Hardening pass, applied after a second review round:** the two
`updateOne` writes (Product quantity, original event's `reversedBy`) now
explicitly check `matchedCount === 1` and throw `NOT_FOUND` rather than
silently trusting that a write inside the transaction necessarily matched
a document, since inventory-mutation code should fail loudly on an
unexpected zero-match write rather than assume correctness because an
earlier read happened to succeed. Also tightened
`originalEvent.reversedBy !== null` to `!= null`, so the already-reversed
check catches `undefined` as well as `null` even though the schema's
default makes this a belt-and-suspenders change under normal operation.

**Files:**
- `src/models/stockEventModel.js` — `entityId`-as-`_id` doubles as the
  idempotency key for this insert-only collection (no separate
  `clientId` field, matching `ARCHITECTURE.md`'s confirmed "server
  rejects/ignores duplicate clientId" contract — for an insert-only
  collection keyed by entityId, existence-by-id already answers that).
  Stores `appliedQuantity` (commit-time-only persistence metadata, never
  part of the domain `StockEvent` shape, and never client-writable — see
  validation below).
- `src/services/stockEventValidation.js` — pure shape/static-field
  validation only, no DB access (everything requiring a lookup lives in
  the transactional service). Went through one full review-correction
  round: the first delivery's `isValidIsoDateTime()` relied on
  `new Date()`'s permissiveness, which accepts freeform strings like
  `"September 2, 2026"` and silently rolls impossible calendar dates
  like `"2026-02-31"` over to `"2026-03-03"` instead of rejecting them.
  Fixed by porting the client's own `dates.js` validators directly
  (exact anchored-pattern match plus, for date-only values, a
  `Date.UTC()` round-trip check) rather than inventing a second,
  possibly-different strictness level. Also tightened `costPerUnit`/
  `purchaseDate` rejection on `REMOVE` events from "rejects a meaningful
  non-null value" to "rejects the key's presence at all, including an
  explicit `null`" — the locked contract's literal wording.
- `src/services/stockEventService.js` — the transactional core; see
  above.
- `src/controllers/stockEventController.js`, `src/routes/stockEventRoutes.js`
  — thin. `GET /api/stock-events` (`?productId=`, `?includeReversed=`),
  `PUT /api/stock-events/:id`. No separate reversal endpoint — a
  reversal is submitted through the same `PUT /:id`, distinguished only
  by `reversalOf` being present, mirroring `reversal.js`'s own domain
  philosophy that reversal is not a separate operation from an ordinary
  stock event.
- `tests/stockEventRoutes.test.js` — 29 tests: basic ADD/REMOVE
  processing including the over-removal clamp, optimistic concurrency,
  idempotency (including the exact stale-`expectedCurrentQuantity`-retry
  scenario), ownership isolation, cross-owner id collision, all three
  reversal invariants (including both directions of the same-type
  rejection, tested separately since a single test could pass against a
  broken ternary that only rejects one direction), validation, listing,
  and **two forced mid-transaction failure tests** — one breaks the
  Product quantity update after the StockEvent insert has already
  "succeeded," the other breaks the `reversedBy` patch specifically —
  each proving genuine rollback (event count and quantity completely
  unchanged) rather than assuming Mongo transactions work because the
  driver documentation said something reassuring.

**Verified locally by the project owner, full backend suite passing
(263/263).** Mongo-free baseline held at 75/75 throughout every pass;
frontend untouched.

---

### 5F — ProductChangeEvent Persistence — ✅ COMPLETE AND FULLY VERIFIED

Renumbered per the Phase 5D scope correction (see 5D's entry above):
`ProductChangeEvent` persistence, originally sketched as part of 5D, is
its own slice here, accepting already-constructed client-generated event
payloads rather than deriving them server-side.

**The scope boundary this phase exists to hold:** the client already
builds complete `ProductChangeEvent` objects locally
(`productService.js`'s `buildChangeEvents()`, comparing old/new Product
state against `TRACKED_FIELD_MAP`) as a separate sync operation
(`entityType: 'productChangeEvent'`) before either it or the corresponding
`product` sync entry reaches the server. This endpoint's job is strictly
to **persist** that already-decided history, ownership-scoped and
idempotent — never to independently diff, infer, or reconstruct what
changed. An early draft of Phase 5D had briefly explored server-side
diffing before this boundary was locked; 5F holds that line rather than
reopening it.

**Product lookup is validation-only, not a mutation trigger:**
`PUT /api/product-change-events/:id` verifies the referenced Product
exists and is owned by the caller (`NOT_FOUND` if not — "doesn't exist"
and "exists under a different owner" are indistinguishable responses,
consistent with every other cross-owner boundary in this project) but
this lookup **never** mutates the Product, never compares `oldValue`/
`newValue` against the Product's actual current field values, and never
recomputes or second-guesses the change being recorded. The Product
lookup exists solely to answer "is this a legitimate reference the caller
is allowed to see," nothing more.

**Idempotency check runs before the Product lookup — the same
retry-safety reasoning as 5E's ordering, deliberately reused rather than
re-derived:** if the idempotency check ran second, a retry of an event
whose first attempt already succeeded — but whose referenced Product has
since been deleted by an unrelated later action — would incorrectly fail
with `NOT_FOUND` instead of returning the already-persisted event as a
no-op. (Archival alone does not trigger this: the lookup filters only on
`{_id, ownerId}`, not `archived`, so an archived-but-not-deleted Product
still satisfies it.) Explicitly tested: the referenced Product is deleted
*after* a successful first write, then a retry with the same event id is
confirmed to still succeed as a no-op, proving the ordering rather than
merely asserting it.

**`accepted` — insert-only in this phase, not yet updatable:**
`accepted` is always server-set to `true` at insert time. The endpoint
rejects any client-supplied `accepted` key at all — including an explicit
`accepted: true` that happens to match what the server would have set —
using the same presence-based (`Object.hasOwn()`, not truthiness) guard
pattern as `Product.quantity` (5D) and `StockEvent.appliedQuantity` (5E).
No update path exists for `accepted` yet. Later-arriving-but-earlier-
timestamped LWW conflict resolution, which could someday need to flip an
already-inserted event's `accepted` to `false`, is explicitly deferred to
**Phase 6** — this phase does not build toward it speculatively.
(`ARCHITECTURE.md`'s MongoDB-schema description of `productChangeEvents`
was found, during the Phase 5G hardening pass below, to have described
this as if the update path already existed; corrected there.)

**Timestamp validation:** `ProductChangeEvent.timestamp` reuses
`stockEventValidation.js`'s exported date/timestamp validators directly
(the client's own ported `dates.js` logic) rather than a second
implementation — same reasoning as 5E: a bare `new Date()` check would
silently accept malformed input and roll over impossible calendar dates.

**Files:**
- `src/models/productChangeEventModel.js` — `entityId`-as-`_id`,
  insert-only, ownership-scoped, `accepted` defaults `true` at the schema
  level (mirroring the service's own default, not a second source of
  truth for it).
- `src/services/productChangeEventValidation.js` — shape validation only;
  re-exports/reuses `stockEventValidation.js`'s timestamp validators
  rather than duplicating them.
- `src/services/productChangeEventService.js` — idempotency check, then
  ownership-scoped Product existence check (validation-only, per above),
  then insert.
- `src/controllers/productChangeEventController.js`,
  `src/routes/productChangeEventRoutes.js` — thin, `requireAuth`-gated,
  `GET /api/product-change-events` (`?productId=`) + `PUT /:id`.
- `tests/productChangeEventRoutes.test.js` — 22 tests: basic persistence,
  ownership isolation, cross-owner id collision (`CONFLICT`), the
  idempotency-survives-deleted-Product retry test described above,
  `accepted`-presence rejection (including the `accepted: true` case),
  timestamp validation, listing.

**Verified locally by the project owner, full backend suite passing
(285/285).** Mongo-free baseline held at 75/75 throughout; frontend
untouched (24 files, 689 tests, unaffected — no frontend files touched in
5C–5F).

---

### 5G — Hardening / Integration Verification — ✅ COMPLETE

**Explicit scope discipline, stated by the project owner and carried into
this entry verbatim because it's the reason this phase is small:** *"We
should not manufacture a 'hardening phase' full of random refactors
because the roadmap happens to have a letter left."* 5G's job was to
verify the claims made across Phases 5A–5F against the actual repository
state — not to add new endpoints, resources, or speculative tests.

**Pass 1 — fresh inspection, no assumptions carried over from prior
session summaries.** Re-cloned the repository fresh, re-ran and
re-confirmed both test baselines directly rather than trusting any
document's stated numbers: **75/75 Mongo-free** (confirmable in-sandbox)
and, separately, the **285/285 full-suite result the project owner had
already confirmed locally, with real network access** — the sandbox
itself did not and cannot run the Mongo-dependent suite (`fastdl.mongodb.org`
returns `403` at the egress proxy, the same standing limitation noted in
every phase since 5A). Inspected, file by file: every mounted route and
its auth boundary, the ownership-isolation pattern at every service,
the error vocabulary and its HTTP mapping against each locked contract,
every use (and non-use) of a Mongoose transaction, timestamp-validation
consistency, and cross-owner/auth-required test coverage across all
seven resource test files.

**Findings, categorized:**

*Blocking correctness/security issues:* none found. No auth bypass, no
cross-owner leak, no silent quantity/history corruption, no error-code
misuse anywhere in the actual code.

*Confirmed hardening gaps (the only three items 5G actually touched):*
1. This file (`PROGRESS.md`) had not been updated when the 5F commit
   landed — it still read "5F–5G — NOT STARTED" with a stale pre-5F test
   count. Fixed by this very entry and the 5F entry above it.
2. `ARCHITECTURE.md`'s `productChangeEvents` schema-section bullet
   described `accepted` as already having an update path ("the one
   exception to events-never-mutated"), which doesn't match the actual
   5F implementation (insert-only, no update path, LWW deferred to Phase
   6). Corrected, and a Phase 5F binding-pattern subsection was added
   alongside the existing 5C/5D/5E ones, documenting the validation-only
   Product lookup and the idempotency-before-lookup ordering as the
   intentional retry guarantees they are, not implementation accidents.
3. `DUPLICATE_ENTITY` existed in the locked error vocabulary
   (`AppError.js`) with a full status mapping but had zero use sites
   anywhere in the codebase — every actual duplicate/cross-owner-
   collision path already correctly threw `CONFLICT`. Removed rather
   than left as an unexplained dead member of a "closed, locked" set;
   `AppError.test.js` updated to assert the resulting nine-code
   vocabulary. If a future phase needs a distinct duplicate-entity
   semantic, it should be reintroduced deliberately, with a real use site
   from the start, not resurrected by guessing what the unused constant
   "probably meant."

*Documentation drift:* the two items above are the only instances found;
no further drift located in `ARCHITECTURE.md`'s other Phase 5 sections
(5C/5D/5E's binding-pattern write-ups were checked line-by-line against
the actual code and match closely).

*Explicitly verified as correct, not touched:* ownership isolation
(`{_id, ownerId}` filter pattern, universal across all four
client-generated-`entityId` services); transaction scoping (5E's
`stockEventService.js` remains the sole session/transaction user in the
entire backend, confirmed by grep, not assumed); error-envelope
consistency (`{error:{code,message}}`, one central `errorHandler.js`,
`Object.hasOwn()` used throughout, not `in`); the insert-only enforcement
model for `StockEvent`/`ProductChangeEvent` (zero stray `update`/
`updateMany` calls outside the two documented exceptions in
`stockEventService.js`); cross-owner and auth-required test coverage,
present and consistent across all seven resource test files; the
frontend/backend timestamp validator parity (`stockEventValidation.js`'s
logic compared directly against `dates.js` and confirmed to be a genuine
port, not a re-derivation).

**Files touched:**
- `backend/src/middleware/AppError.js` — `DUPLICATE_ENTITY` removed from
  `ERROR_CODES` and `DEFAULT_STATUS_BY_CODE`; header comment updated to
  record the removal and why, consistent with this project's practice of
  logging corrections rather than silently rewriting history.
- `backend/tests/middleware/AppError.test.js` — removed the
  `DUPLICATE_ENTITY` status assertion; updated the vocabulary-count test
  to the resulting nine codes.
- `docs/ARCHITECTURE.md` — corrected `productChangeEvents.accepted`
  description; added the Phase 5F binding-pattern subsection.
- `docs/PROGRESS.md` — this entry, plus the 5F entry above it.

**No endpoints, resources, indexes, or transactions were added or
changed. No speculative tests were added** — Pass 1's coverage audit
found no genuine gaps in cross-owner or auth-required test coverage, so
nothing else was in scope.

**Verification:** Mongo-free suite re-run after the `AppError.js` change,
still **75/75, 0 failures**. Mongo-dependent test files were checked by
inspection (grep) for any `DUPLICATE_ENTITY` reference — none found — and
remain unverified-in-sandbox per the standing limitation; genuine
pass/fail confirmation for those requires the project owner running
locally, same as every phase since 5A.

## Phase 6 — Sync engine — IN PROGRESS

### Pass 1 — Repository investigation — ✅ COMPLETE

Investigation-only pass, no implementation, per the locked instruction
for this pass. Re-confirmed HEAD (`b4eedf2`) and both test baselines
fresh from source rather than trusting any prior document — Mongo-free
backend **75/75**, frontend **689/689** at the time of this pass (before
Phase 6A's new tests existed).

Established, from direct repository evidence, not from architectural
memory:

- **What already exists:** the Dexie `syncQueue` table; all four
  repositories (`classificationRepository.js`, `productRepository.js`,
  `stockEventRepository.js`, and `productRepository.js`'s
  `ProductChangeEvent` builder) enqueue atomically alongside their local
  domain writes; the `entityId`/`clientId` conventions documented above
  were already correctly implemented in code.
- **What does not exist at all, confirmed by repo-wide search:** any
  sync processor/queue-drain loop, any HTTP client (zero `fetch`/`axios`/
  `XMLHttpRequest` matches anywhere in `frontend/src`), any retry/backoff
  logic, any `navigator.onLine`/online-event listener, any startup- or
  connectivity-triggered sync, any status transition on a queue row
  (`attempts`/`status`/`lastError` are written once as `0`/`'pending'`/
  `null` and never touched again by any code path), and any frontend
  authentication/token handling (`frontend/src/api/`,
  `frontend/src/auth/`, and `frontend/src/data/sync/` were all
  confirmed-empty directories at the start of this pass).
- **Three real wire-contract gaps**, confirmed by reading the actual
  backend validators against the actual queued payloads (not assumed):
  the `product` queue payload always carries `quantity`, which the
  backend rejects by presence unconditionally; the `stockEvent` queue
  payload carried `appliedQuantity` (which the backend also rejects by
  presence) but was missing the backend-required `expectedCurrentQuantity`
  entirely; the `productChangeEvent` queue payload always carries
  `accepted: true`, which the backend rejects by presence unconditionally.
  These became Phase 6A's scope.
- **The `reversedBy` sync gap — flagged here, later confirmed NOT a real
  gap:** at the time of this investigation pass, reversing a stock event
  appeared to patch the original event's `reversedBy` field locally with
  no corresponding `syncQueue` entry for that patch, and the repository's
  own code comments described this as an intentionally-flagged open
  Phase 6 decision. **Phase 6B0's cross-boundary verification (below)
  traced both sides together and found this was a false alarm** — the
  backend's existing reversal transaction (built independently, in Phase
  5E) already derives and persists `original.reversedBy` from the
  reversal event's own `reversalOf` field, atomically, with no separate
  request needed. This entry is left as originally written, with this
  correction appended, rather than rewritten, per this project's practice
  of logging corrections explicitly instead of silently editing history.
- **LWW / `accepted` semantics:** confirmed documented-only, matching the
  Phase 5F/5G findings — no code, client or server, currently compares
  timestamps or mutates an already-inserted `accepted` value.

Full findings recorded in the Pass 1 investigation report (see project
history); not reproduced in full here to avoid duplicating the same
narrative in two places — this entry captures what carried forward into
Phase 6A's locked scope.

### Phase 6A — Sync wire-contract repair — ✅ COMPLETE

Scope, locked before implementation: fix the three wire-contract
mismatches Pass 1 found, and only those — no queue draining, no HTTP
client, no retries, no auth, no network listeners, no conflict
resolution, no LWW, no `reversedBy` synchronization. Deliberately framed
as "make the existing queue payload translatable into a backend-valid
request," not "build the sync engine."

**Design decision, made explicitly before implementation:** local
storage keeps carrying `quantity` (Product), `appliedQuantity`
(StockEvent), and `accepted` (ProductChangeEvent) exactly as before —
these fields are needed for local correctness (reversal, audit display)
independent of sync. Rather than mutate what repositories persist, a new
shared module owns the local-to-wire translation as its own concern:

```
syncQueue entry → createSyncRequest(entry) → { method, path, body }
```

**`frontend/src/data/sync/syncRequest.js`** (new file) — owns entity-type
routing (all seven queue entity types), HTTP method mapping (every
current Phase 5 write endpoint is `PUT /:id`), endpoint-path construction
keyed by `entityId`, and wire-payload serialization: strips `quantity`
from `product` bodies, strips `appliedQuantity` from `stockEvent` bodies
while preserving `expectedCurrentQuantity`, strips `accepted` from
`productChangeEvent` bodies, and passes classification payloads through
unchanged (confirmed to need no stripping). Deliberately contains no
`fetch`/HTTP execution, no queue-processing, no retry logic — verified by
direct grep as part of this phase's completion gate, not merely stated.
Unknown `entityType` throws `UnknownSyncEntityTypeError` rather than
silently producing a malformed request. Never mutates the queue entry or
its payload — every serializer returns a new object.

**A second, more subtle gap surfaced and fixed during implementation, not
part of the original Pass 1 list:** the `stockEvent` queue *producer*
(`stockEventRepository.js`'s `buildStockEventSyncEntry()`) never included
`expectedCurrentQuantity` in the payload it built in the first place —
so the serializer alone had nothing real to preserve. Traced to source:
`expectedCurrentQuantity` was already a parameter of both `commit()` and
`commitReversal()` (used for the local optimistic-concurrency check
against the just-read `Product.quantity`), simply never threaded into
the sync-entry builder. Fixed by adding it as a third parameter to
`buildStockEventSyncEntry()` and passing it through at both call sites —
`commit()`'s ordinary path and `commitReversal()`'s reversal path both
now capture and queue the exact value observed at commit time, never
recomputed on retry.

**Files changed:**
- `frontend/src/data/sync/syncRequest.js` — new, ~200 lines.
- `frontend/src/data/sync/syncRequest.test.js` — new, 29 tests: routing
  for all seven entity types, classification pass-through, product/
  stockEvent/productChangeEvent stripping and field-preservation
  (including falsy/null/zero edge values), whole-entry no-mutation,
  unknown-entityType handling.
- `frontend/src/data/repositories/stockEventRepository.js` —
  `buildStockEventSyncEntry()` gained the `expectedCurrentQuantity`
  parameter; both call sites updated.
- `frontend/src/data/repositories/stockEventRepository.test.js` — 4 new
  tests, purely additive: `commit()`'s queue entry carries the exact
  `expectedCurrentQuantity` observed at commit time; that entry also
  retains `appliedQuantity` alongside it; `commitReversal()`'s queue
  entry carries the same guarantee (proven via a genuine over-removal/
  clamp scenario, not a degenerate case); and a full producer-to-wire
  pipeline test — a *real* `commit()` call, its *real* resulting queue
  row pulled from `db.syncQueue`, fed through the *real*
  `createSyncRequest()` — confirming `expectedCurrentQuantity` survives
  and `appliedQuantity` is stripped. This last test exists specifically
  because an earlier round of this phase's own tests had only proven the
  serializer's stripping/preservation logic against hand-built fixtures
  that already contained `expectedCurrentQuantity` — which verified the
  serializer but not the actual producer, and did not catch the producer
  gap on its own. Caught in review, not self-caught; recorded here rather
  than silently absorbed.

**Verification:** frontend suite **722/722** (previous baseline 689 +
29 new `syncRequest.test.js` + 4 new `stockEventRepository.test.js`
tests, zero regressions); backend Mongo-free **75/75**, unaffected (no
backend files touched in this phase). `git diff --check` clean on every
touched/new file; all confirmed LF-only.

**Explicitly out of scope, confirmed absent by this phase's own
completion-gate grep (no `fetch`/`XMLHttpRequest`/`axios`/timers/network
listeners in the new module):** HTTP execution, queue draining, retries/
backoff, network listeners, authentication, conflict resolution, LWW.
All remain open for later Phase 6 passes. (`reversedBy` synchronization
was also listed here at the time this phase closed; Phase 6B0, directly
below, subsequently determined it was never actually open — see that
entry for the full trace.)

### Phase 6B0 — Reversal synchronization cross-boundary verification — ✅ COMPLETE

**Investigation-only pass, no implementation** — scoped specifically to
resolve the `reversedBy` sync question Pass 1 and Phase 6A had both
flagged (based on the frontend repository's own code comments) but
neither had verified against the backend side.

**The question this pass actually answered, reframed from an initial
"which of two designs should we build" framing to the more useful "does
a gap exist at all":** does the existing reversal `stockEvent` queue
entry, once it syncs through the normal `PUT /api/stock-events/:id`
path, already give the backend everything it needs to derive and persist
`original.reversedBy`, with no new queue-entry type required?

**Traced the complete chain from fresh source, both sides together:**
- `createReversalEvent()` (`frontend/src/domain/stock/reversal.js`)
  sets `reversalEvent.reversalOf = originalEvent.id` at construction —
  confirmed present on the domain event from the start, not something
  the repository has to add.
- `commitReversal()`'s `buildStockEventSyncEntry()` call spreads the
  full reversal event (including `reversalOf`) into the queue payload,
  alongside `appliedQuantity` and `expectedCurrentQuantity`.
- `createSyncRequest()`'s `serializeStockEventBody()` strips only
  `appliedQuantity` — `reversalOf` and `expectedCurrentQuantity` pass
  through to the wire request unchanged.
- `stockEventValidation.js`'s `assertValidStockEventPayload()` reads and
  normalizes `reversalOf` from the request body (does not reject it).
- `stockEventService.js`'s `processEvent()` — **Step 4** loads the
  original event by `validated.reversalOf`, validates the three reversal
  invariants (same product, opposite type, quantity matches the
  original's `appliedQuantity`); **Step 8** — reached only after the
  reversal event itself is successfully inserted — sets
  `originalEvent.reversedBy = urlId` (the reversal event's own id) via
  `StockEventModel.updateOne()`, in the **same transaction/session** as
  the reversal event's insert and the product quantity update.

**Retry/idempotency, traced explicitly:** Step 1 of `processEvent()`
(idempotency check on `{_id: urlId, ownerId}`) runs before Step 4-8 on
every request, including retries. A dropped-response retry of an
already-succeeded reversal returns the existing event immediately and
never re-reaches the reversal validation or the `reversedBy` patch — so
a retry cannot create a duplicate reversal, corrupt `reversedBy`, or fail
on a stale `expectedCurrentQuantity`.

**Verdict: CONFIRMED SUFFICIENT.** No implementation changes were made.
The reversal `stockEvent` queue entry, as it already exists post-6A, is
the complete synchronization operation — the backend derives the
`reversedBy` relationship server-side from `reversalOf`, atomically and
idempotently, with no separate queue-entry type, no client-side
`reversedBy` patch synchronization, and no additional backend work
needed.

**Files changed — documentation-only correction, no logic changed:**
- `frontend/src/data/repositories/stockEventRepository.js` — the file
  header and `commitReversal()`'s own JSDoc both described remote
  `reversedBy` convergence as "a Phase 6 decision, explicitly deferred"
  and "NOT addressed by a separate sync queue entry" — accurate about
  what the repository itself does, but misleading about whether that was
  a gap. Corrected to state plainly that this was verified sufficient by
  Phase 6B0, with a pointer to this entry.
- `docs/PROGRESS.md` — the Pass 1 entry's `reversedBy` bullet corrected
  with an appended note (left in place rather than rewritten, per this
  project's practice of logging corrections rather than silently editing
  history) plus this new entry; the stale "all remain open" claim at the
  end of the Phase 6A entry corrected.
- `docs/ARCHITECTURE.md` — no changes were needed; it never described
  `reversedBy` as an open Phase 6 gap in the first place (the misleading
  framing existed only in the repository's own code comments and in
  `PROGRESS.md`'s Pass 1 entry).

**Verification:** no domain/repository/sync logic changed, so no test
re-run was required for correctness; the existing 722/722 frontend and
75/75 backend Mongo-free baselines are unaffected. `git diff --check`
clean; touched files confirmed LF-only.

**Planning impact:** the roadmap simplifies — there is no separate
"reversal convergence implementation" milestone. The next real dependency
is frontend authentication (Phase 6B1: contract investigation, before any
implementation), since every Phase 5 sync target endpoint requires
`requireAuth` and the frontend currently has no token/session handling at
all.

### Phase 6B1 — Frontend authentication contract investigation — ✅ COMPLETE

**Investigation only, no implementation** — scoped to derive the actual
backend auth contract fresh from source before building anything, rather
than trusting `ARCHITECTURE.md`'s existing "Authentication" section at
face value. That caution was explicitly warranted: some of that section's
claims turned out to be accurate-but-unverified design intent rather than
confirmed fact, since no frontend auth code exists yet to check them
against.

**Confirmed from source, accurate, now cited in `ARCHITECTURE.md`:**
- Four endpoints: `POST /api/auth/login` (`{username,password}` →
  `{accessToken,refreshToken}`), `POST /api/auth/refresh`
  (`{refreshToken}` → `{accessToken,refreshToken}`, both rotated),
  `POST /api/auth/logout` (`{refreshToken}` → `{success:true}` always,
  non-oracle, unauthenticated by design), `PATCH /api/auth/password`
  (behind `requireAuth`, revokes every refresh token as one atomic
  update).
- Access token: JWT, `{sub: userId}` payload only, **15-minute expiry**
  (`.env.example` default). Refresh token: opaque 256-bit hex, SHA-256
  hashed for storage, **90-day expiry**.
- **Refresh rotation is one-time-use, not sliding-window**: every
  `/refresh` call atomically removes the presented token's entry and
  issues a brand-new one in the same write. A client must persist the
  newly-rotated refresh token immediately — the previous one is dead the
  instant rotation succeeds. Two concurrent refresh calls with the same
  old token: exactly one wins, the other gets `401`.
- `requireAuth` is fully stateless (zero DB reads per ordinary request,
  confirmed by source inspection, not just its own header comment).
- No device-registration endpoint exists; a device becomes "trusted"
  simply by possessing a valid refresh token from a successful login,
  tracked server-side only via a `User-Agent`-derived `deviceLabel` for
  display/audit, not access control.
- The `session` Dexie table (`key`-indexed, single-row) has no code
  reading or writing it anywhere (reconfirmed by grep this session,
  matching Pass 1's finding) — its only description anywhere is its own
  generic schema comment ("single-row trusted-device token"), which does
  not specify whether that means the refresh token, the access token, or
  something else.

**One real factual correction found and fixed in `ARCHITECTURE.md`'s
Authentication section:** the previous text conflated two different
mechanisms — refresh-token revocation and access-token natural expiry —
into a single claim ("password change → every device's next sync attempt
gets 401") that was imprecise about timing. Corrected to state plainly
that a password change invalidates refresh tokens immediately but has NO
effect on an already-issued access token, which remains valid and
accepted by every ordinary endpoint for up to its remaining 15-minute
window regardless of the password change — the 401 only appears once
that device's access token expires and it attempts to refresh.

**Explicitly left uncorrected, per instruction, pending Phase 6B2:** the
storage-location claims ("JWT kept in memory only," "refresh token stored
in the `session` table") remain in the document as stated, but are now
explicitly flagged as design intent to be locked by Phase 6B2, not
confirmed current behavior — since no frontend code exists yet to verify
either claim against.

**Files changed:** `docs/ARCHITECTURE.md` only (the Authentication
section). No code changed; no tests affected.

**A documentation slip caught and fixed while making this entry:** the
prior turn's Phase 6B0 edit had accidentally dropped the
`## Phase 7 — Dashboard + classification management UI — NOT STARTED`
heading from this file (a `str_replace` boundary error, not a deliberate
removal) — caught during this entry's own insertion point check and
restored. Recorded here explicitly rather than silently fixed, per this
project's practice.

**Open items carried into Phase 6B2, per review:** single-flight refresh
(if multiple requests hit 401 concurrently, only one refresh call should
fire, with the rest awaiting its result rather than each independently
racing to rotate the same token), a bounded retry policy (at most one
retry-after-refresh per request, not an unbounded loop), the exact
`session` table shape, and explicit offline-vs-logged-out state handling
(an expired/unrefreshable session must not be treated as "log the user
out of the local app" — local data stays usable per PRD §34/§35).

**All items above were resolved by Phase 6B2** (`sessionStore.js`,
`authClient.js`, `authManager.js`, `apiClient.js` — composition-root
wired). Full detail intentionally not duplicated here; see the 6B2
entries below.

### Phase 6B2 — Frontend authentication & session — ✅ COMPLETE

Implemented in five ordered chunks, each with focused tests run before
moving to the next, per the locked contract:

- **6B2-a `sessionStore.js`** — Dexie `session`-table persistence for the
  refresh token only (`getRefreshToken`/`setRefreshToken`/
  `clearRefreshToken`). Deliberately does NOT validate the shape of what
  it reads back — that's `authManager.js`'s job, not this module's,
  confirmed correct in review. 16 tests.
- **6B2-b `authClient.js`** — stateless HTTP calls to the four backend
  auth endpoints (`login`/`refresh`/`logout`/`changePassword`), with two
  distinct error types (`AuthApiError` vs. `AuthNetworkError`) so callers
  can tell "the server said no" apart from "never reached the server."
  29 tests.
- **6B2-c `authManager.js`** — the single runtime authentication
  authority: in-memory-only access token, explicit
  authenticated/unauthenticated status, login (atomic credential
  install, failure leaves an existing session untouched), session
  restoration (a thin wrapper over refresh — no separate mechanism),
  single-flight refresh (concurrent callers share one in-flight promise
  and one consumed refresh token), and logout (best-effort server call,
  unconditional local clear, never throws, never retries). Validates the
  shape of what `sessionStore.getRefreshToken()` returns itself, per the
  boundary above. 38 tests — two real bugs found in the test fixtures
  themselves during this chunk (a stateful mock overridden with a
  constant `mockResolvedValue`, disconnecting it from its own state),
  fixed by seeding the mock's constructor instead of weakening the
  assertions.
- **6B2-d `apiClient.js`** — generic authenticated request wrapper,
  `request({method, path, body})` matching `createSyncRequest()`'s output
  shape exactly, so a future sync processor can chain
  `apiClient.request(createSyncRequest(entry))` directly. Bounded 401
  recovery: exactly one refresh, exactly one retry, a second 401 on the
  retry never triggers a second refresh. Deliberately does not re-prove
  `authManager`'s single-flight guarantee — only that `apiClient` calls
  `refresh()` once per 401 it personally observes, delegating the actual
  collapsing to `authManager`. 25 tests — one real bug in a test fixture
  (a non-single-flight mock needed per-call resolvers, not one shared
  closure variable), fixed with `vi.waitFor()`.
- **6B2-e composition-root wiring** — `main.jsx` constructs
  `sessionStore → authClient → authManager → apiClient` in that order
  and exposes `authManager`/`apiClient` through the existing
  `AppContext`, additive to the existing service wiring. Confirmed the
  locked dependency direction is structurally enforced, not just
  documented: zero cross-imports exist between any of the four `auth/`
  modules (grepped, not assumed) — `sessionStore`/`authClient` cannot
  reach `authManager`, and `authManager` cannot reach `apiClient`. Since
  `main.jsx` has no test file (consistent with existing convention — the
  Vite entry point is never unit-tested) and nothing imports it, the
  exact construction chain was additionally exercised manually outside
  React (real `createDatabase()`, real modules, no mocks) to get genuine
  confirmation beyond visual inspection.
- **6B2-f integration/regression verification** — confirmed no
  sync-engine behavior anywhere in `auth/` (grepped for
  `syncQueue`/`navigator.onLine`/`addEventListener`/timers — only found
  in comments describing what's explicitly out of scope), confirmed zero
  backend files touched, and specifically verified the exact seam Phase
  6C would depend on — `apiClient.request(createSyncRequest(entry))` —
  actually works end-to-end with real (not mocked) `createSyncRequest()`
  output.

**Files:** `frontend/src/auth/{sessionStore,authClient,authManager,apiClient}.js`
+ matching `.test.js` files; `frontend/src/main.jsx` and
`frontend/src/contexts/AppContext.jsx` modified (both additive).

**Verification:** frontend suite progressed **738 → 767 → 805 → 830**
across the four implementation chunks (6B2-a through 6B2-d), holding at
**830/830** through 6B2-e/6B2-f with zero regressions at every step.
Backend Mongo-free **75/75**, unaffected throughout (zero backend files
touched in any 6B2 chunk). `git diff --check` clean at every chunk; every
touched/new file confirmed LF-only.

### Phase 6C-0 — Queue processor contract investigation + documentation correction — ✅ COMPLETE

**Investigation-only, no processor code written yet.** Before locking the
Phase 6C (queue processor) contract, re-read the actual `syncQueue`
producers, the Dexie schema, and both docs fresh from source — the same
discipline as every prior contract-lock in this project.

**Confirmed from source:**
- `syncQueue`'s `status` column is indexed
  (`'++localId, entityType, entityId, status, createdAt'`), so
  `where('status').equals('pending')` is an efficient query, not a full
  scan.
- `attempts`, `lastError`, and any `status` value beyond the initial
  `'pending'` write are read nowhere in the codebase — reconfirmed fresh,
  zero hits. No `syncQueue.delete()`/`.update()` precedent exists either.
  The processor's lifecycle management is being designed from a genuine
  blank slate in the *implementation*.
- **A real documentation/implementation conflict, not a blank slate in
  the *design*:** `ARCHITECTURE.md`'s `SyncQueueEntry` schema table
  documented `status: 'pending' | 'syncing' | 'done' | 'failed'` and
  `lastError: string | null` — written speculatively early in the
  project, before any producer or processor existed, and never
  cross-checked against what producers actually ended up writing
  (`'pending'` only, universally). This is corrected above, in the "Sync
  model" section, rather than the Phase 6C implementation silently
  diverging from what the doc said.
- `apiClient.request()` can surface **four** distinct error types, not
  two: `ApiRequestError` (non-2xx, non-401-recoverable, has `.code`/
  `.status`), `ApiNetworkError` (transport failure), `AuthApiError` (the
  401-triggered refresh itself failed because the refresh token was
  rejected — session already cleared by `authManager` by the time this
  propagates), `AuthNetworkError` (the 401-triggered refresh failed due
  to network — session deliberately left intact). This directly shapes
  the processor's failure-classification switch, locked below.
- A real asymmetry in *why* each operation type is retry-safe, worth
  stating explicitly rather than leaving implicit: `upsert` entities
  converge structurally (no explicit dedup check needed, resending the
  same payload is harmless by construction); `insert` entities
  (`stockEvent`/`productChangeEvent`) rely on the backend's explicit
  `clientId`-keyed idempotency check (Phase 5E/5F, re-verified for the
  reversal case in 6B0).

**Locked Phase 6C contract** (documented in full in `ARCHITECTURE.md`'s
"Sync model" section — status vocabulary and lifecycle — summarized
here):

```
lifecycle:        pending → processing → delete (success)
                   pending/processing → failed (permanent rejection)
crash recovery:    stale 'processing' rows reset to 'pending' on startup
ordering:          strict global FIFO by localId
concurrency:       exactly one queue item in flight at a time
concurrent drain:  shared single drain (processor-level guard, distinct
                   from authManager's own single-flight refresh guard)
delivery model:    at-least-once, not exactly-once (documented + why)
lastError:         bounded string, NOT a structured object -- matches
                   the existing documented type, avoids schema churn
auth:              fully delegated to apiClient/authManager; the
                   processor only branches on which error type it gets
                   back, never re-implements refresh/retry itself
out of scope:      navigator.onLine, connectivity listeners, timers,
                   backoff, background sync, service workers, any
                   queue-recovery UI for 'failed' entries
```

**Failure classification, locked:**

| Outcome | Action |
|---|---|
| `apiClient.request()` resolves | Delete the queue row |
| `ApiNetworkError` | Keep `pending`, stop the current drain |
| `AuthNetworkError` | Keep `pending`, stop the current drain |
| `AuthApiError` | Keep `pending`, stop the current drain (session is dead; user must re-authenticate) |
| `ApiRequestError`, status `408`/`429`/`5xx` | Keep `pending`, stop the current drain (transient) |
| `ApiRequestError`, any other 4xx | Mark `failed`, record `lastError`, continue the drain with the next entry |

A `failed` entry is retained (never deleted) and excluded from further
automatic processing "until a later, explicitly-defined recovery
mechanism changes its state" — Phase 6C implements the state, not the
recovery mechanism, deliberately avoiding scope creep into a retry UI.

**Files changed this entry:** `docs/ARCHITECTURE.md` only (the
`SyncQueueEntry` schema table and its surrounding "Sync model" section).
No code changed; no tests affected by this entry itself.

**Next:** Phase 6C-1 (queue lifecycle + crash recovery) through 6C-6
(final regression/scope gate), implemented in the same small-chunk,
test-after-every-chunk discipline as every phase so far.

### Phase 6C — Queue processor — ✅ COMPLETE (6C-0–6C-6)

Implemented in the same locked-contract-first, small-chunk discipline as
every phase before it. Full contract locked in 6C-0 (see that entry
above); this entry summarizes what was actually built against it and the
final closure gate.

**Files added, no existing 6A/6B files modified except where noted:**
- `frontend/src/data/sync/syncQueueLifecycle.js` (6C-1) — pure Dexie
  lifecycle primitives: `claimNextPending()` (atomic claim inside one
  `rw` transaction, verified empirically against the real
  `fake-indexeddb` backend to return ascending-`localId`/FIFO order, not
  merely assumed from Dexie's documentation), `markSucceeded()` (delete,
  no `done` state), `markFailed()` (retain + bounded-string `lastError`),
  `recoverStaleProcessingEntries()` (crash recovery). 26 tests.
- `frontend/src/data/sync/syncEntryExecutor.js` (6C-2) — one claimed
  entry, one HTTP attempt: `createSyncRequest(entry) → apiClient.request()`,
  normalizing all four possible thrown error types
  (`ApiRequestError`/`ApiNetworkError`/`AuthApiError`/`AuthNetworkError`)
  into a discriminated outcome rather than throwing; rethrows anything
  outside those four rather than misclassifying an unexpected bug.
  `createSyncRequest(entry)` deliberately sits outside the try/catch — a
  malformed local queue entry throws directly rather than being
  misclassified as a network/API failure, an intentional boundary
  confirmed correct in review, not changed. 15 tests.
- `frontend/src/data/sync/syncFailureClassifier.js` (6C-3) — pure
  decision logic (no db access, no execution) mapping each
  `SYNC_OUTCOME` to the locked action: success → delete;
  `ApiNetworkError`/`AuthNetworkError`/`AuthApiError` → stop the drain;
  `ApiRequestError` with `408`/`429`/`5xx` → stop the drain (transient);
  any other `ApiRequestError` → mark failed with a formatted
  `"CODE: message (status)"` string. 27 tests, with explicit boundary
  coverage at every edge the locked table implies (407/408, 429/430,
  499/500, 599 upper bound).
- `frontend/src/data/sync/syncDrainer.js` (6C-4) — the FIFO drain loop
  with a single-flight concurrent-drain guard (a distinct,
  processor-level mechanism from `authManager`'s own single-flight
  refresh guard — not a reuse of it). Recovery runs once per actual
  drain execution, not once per `drain()` call — a caller joining an
  in-flight drain does not trigger a second recovery pass, verified with
  a spy. Strict sequential processing (max-concurrency-1 verified with
  an artificial-delay fixture). Permanent failures continue the drain;
  transient/auth failures stop it with the entry left `processing` for a
  later drain's own recovery pass to reclaim. An unexpected error from
  `executeSyncEntry`/`classifySyncOutcome` propagates and rejects
  `drain()` rather than being caught and reinterpreted as queue policy —
  the entry stays `processing`, untouched. 23 tests.
- `frontend/src/data/sync/syncDrainer.integration.test.js` (6C-5) —
  full-chain composition verification: every real production module
  (`sessionStore`/`authClient`/`authManager`/`apiClient`/
  `syncQueueLifecycle`/`syncEntryExecutor`/`syncDrainer`) wired exactly
  as the composition root does, with only `fetch` itself mocked. 10
  scenarios proving cross-module seams specifically — mixed entity types
  in one drain all correctly serialize through the real `syncRequest.js`
  stripping (the strongest single proof that 6A and 6C are genuinely
  composed, not just individually correct); 401 recovery fully
  transparent to the drain/classifier layer; a genuinely-expired refresh
  token propagating as a real `AUTH_ERROR` and clearing real
  `authManager` state; permanent rejection producing the real formatted
  `lastError`; crash recovery and network failure through the complete
  real chain. No source module added in this pass — verification only.

**Documentation correction, folded into 6C-0 before any implementation**
(not repeated in full here — see that entry above): `ARCHITECTURE.md`'s
`SyncQueueEntry.status` vocabulary was speculatively documented early in
the project as `'pending' | 'syncing' | 'done' | 'failed'`, before any
producer or processor existed, and never cross-checked against what
producers actually wrote (`'pending'` only). Corrected to
`'pending' | 'processing' | 'failed'` — matching what 6C actually
implements — with the full lifecycle, crash-recovery, and at-least-once
delivery model documented alongside it.

**Test progression across the six sub-phases:**
```
830 (end of 6B2) → +26 (6C-1) → 856
                  → +15 (6C-2) → 871
                  → +27 (6C-3) → 898
                  → +23 (6C-4) → 921
                  → +10 (6C-5) → 931
```
Zero regressions at any step. Backend Mongo-free held at **75/75**
throughout — zero backend files touched anywhere in Phase 6C.

**Real bugs found and fixed during implementation — all in test
fixtures, none in the shipped implementation modules** (each caught by
actually running the tests, not assumed correct from reading the code):
- 6C-2: none.
- 6C-3: none.
- 6C-4: three, all in `syncDrainer.test.js` — a `seedEntry()` helper
  whose `...overrides` spread silently clobbered a computed `entityId`
  back to its unprefixed form; a single-flight test that assumed a mock
  executor's resolver would be assigned synchronously when it's actually
  microtask-scheduled behind `recovery → claim → execute` (fixed with
  `vi.waitFor()`); a "fresh drain execution" test that tried to prove
  its point using an entry with no registered mock outcome, which would
  have crashed the real classifier rather than testing anything
  meaningful.
- 6C-5: five, all the same class — calling `authManager.restoreSession()`
  before `mockFetchQueue()` had installed `global.fetch`, producing a
  genuine "fetch is not defined." Fixed by reordering, not by changing
  any assertion.

**6C-6 — final regression/scope gate, this entry's own closure:**
- `git status`: 6C's own footprint is exactly 9 files, all new, all
  under `frontend/src/data/sync/` — 4 source modules
  (`syncQueueLifecycle.js`/`syncEntryExecutor.js`/
  `syncFailureClassifier.js`/`syncDrainer.js`) + 5 test files. No
  existing 6A/6B source file was modified by Phase 6C itself.
- Grepped every 6C source file (excluding tests) for
  `navigator.onLine`/`addEventListener`/`setInterval`/`setTimeout`/React/
  UI concerns: zero hits. No connectivity listeners, timers, polling, or
  UI code exists anywhere in the shipped Phase 6C modules.
- Confirmed `syncDrainer` is **not** wired into `main.jsx`/`AppContext.jsx`
  — zero references, checked directly. This is correct and expected: no
  6C sub-phase ever included composition-root wiring in its locked
  scope, unlike Phase 6B2 which had an explicit 6B2-e wiring chunk.
  **This is a deliberate, named gap, not an oversight:** the sync
  modules exist and are proven (via 6C-5) to compose correctly together,
  but nothing in the running application currently calls `drain()`
  anywhere. Startup triggers, connectivity triggers, and the wiring
  itself remain explicitly out of Phase 6C's locked scope for a later
  pass.
- Re-verified the shipped `syncFailureClassifier.js` against the locked
  6C-0 table line-by-line: exact match, no drift introduced during
  implementation.
- Re-verified the shipped status vocabulary (`'pending'`/`'processing'`/
  `'failed'`, grepped directly from `syncQueueLifecycle.js`) matches the
  corrected `ARCHITECTURE.md` documentation exactly — no drift.
- Full suite re-run fresh for this closing gate: frontend **931/931**,
  backend Mongo-free **75/75**. `git diff --check` clean. Every 6C file
  (source and test) reconfirmed LF-only.

**Explicitly out of scope, still open for later Phase 6 work:** queue
draining being *triggered* by anything — no startup trigger, no
`navigator.onLine`/connectivity listener, no timers/backoff, no
background sync, no service worker integration, no composition-root
wiring of `syncDrainer` at all, no UI (no toasts, no sync-status
indicator, no manual "retry failed items" affordance for entries in the
`failed` state), no LWW/`accepted` reconciliation, and the
`recoverStaleProcessingEntries()` read-outside-write-transaction
distinction flagged during 6C-1's review remains worth preserving if a
future pass introduces true concurrent drain protection beyond the
current single-flight guard.

### Phase 6D — Application reachability (triggers + wiring) — ✅ COMPLETE

Phase 6C deliberately shipped a fully tested sync engine with no
application-level way to reach it — this phase closes that gap. Locked
before implementation, same discipline as every phase so far: do not
redesign or reopen anything 6C locked (queue lifecycle, ordering,
concurrency, failure behavior, payload preservation, the sync boundary
itself all remain exactly as 6C built them).

**6D-0 — investigation, no code.** The single most important finding:
**neither `authManager.restoreSession()` nor `authManager.login()` is
called anywhere in the actual application** — confirmed by grep, zero
real call sites, only test usage. There is no login page, no login
route. This directly shaped scope: a "successful interactive login
triggers sync" requirement has no real event to attach to yet, since no
login UI exists. Also confirmed: `recoverStaleProcessingEntries()` is
already called automatically at the start of every `drain()` (built in
6C-4) — no separate recovery wiring was needed, only wiring to call
`drain()` itself. Traced precisely through source that an unauthenticated
`drain()` call is already safe: the resulting request has no
`Authorization` header, the backend returns `401`, and the existing
401-recovery path in `apiClient.js` (built in 6B2-d) already attempts a
refresh — meaning a connectivity trigger needs no auth-readiness gating
of its own, and multiple trigger sources firing concurrently are already
safe via `syncDrainer`'s existing single-flight guard (6C-4). Also
confirmed: `claimNextPending()` only ever selects `status === 'pending'`
— a `failed` entry is already structurally and permanently excluded from
every future drain, so no application-level trigger needs any special
handling for `failed` entries at all.

**Review correction before implementation, locked:** the original
proposal would have triggered a drain merely because
`restoreSession()` resolved without throwing — but `restoreSession()`
resolves normally even when there is no persisted refresh token,
leaving the manager `unauthenticated`. Corrected contract: check
`authManager.getStatus() === AUTH_STATUS.AUTHENTICATED` *after*
`restoreSession()` resolves, and drain only then. A second correction:
infrastructure triggers (`syncTriggers.js`) connect directly to
`authManager`/`syncDrainer` in `main.jsx`, not routed through
`AppContext` — `syncDrainer` is still exposed through context, but only
for future UI consumers, not as the mechanism by which startup/
connectivity triggers reach it.

**6D-1 — composition-root wiring.** `main.jsx` now constructs
`syncQueueLifecycle(db) → syncEntryExecutor({apiClient}) →
syncDrainer({syncQueueLifecycle, syncEntryExecutor})`, and exposes
`syncDrainer` through the existing `AppContext` for future consumers.
No triggers yet in this slice. Verified with the same discipline as
6B2-e: since `main.jsx` has no test file, the real construction chain
was exercised manually outside React (real `createDatabase()`, real
modules, no mocks) — including an actual `drain()` call against a real
empty queue, confirming `{processed:0, failed:0, stopped:false,
reason:null}`, not merely that construction didn't throw.

**6D-2/6D-3 — `frontend/src/data/sync/syncTriggers.js`.**
`triggerStartupSync({authManager, syncDrainer})`: attempts
`restoreSession()`, drains only if status becomes `AUTHENTICATED`
afterward. `registerConnectivitySyncTrigger({syncDrainer})`: a single
`window.addEventListener('online', ...)` that calls `drain()` directly,
unconditionally, with no gating — per the 6D-0 finding that none is
needed. Both wired directly in `main.jsx`, not through context. The
deferred login-trigger seam (successful `authManager.login()` should
call `syncDrainer.drain()` exactly like the startup trigger does) is
documented in the file's own header comment, not built, since no login
UI exists to attach it to.

**Review-caught fix, folded in before closure:** the first
implementation of `triggerStartupSync()` caught *every* error from
`restoreSession()` indiscriminately — including a genuine unexpected
programming defect, which would have been silently treated the same as
"no session to restore." Corrected to catch only `AuthApiError`/
`AuthNetworkError` (the two documented, expected restoration-failure
types) and rethrow anything else, matching the same rethrow-on-
unrecognized-error discipline `syncEntryExecutor.js` established in
6C-2. Two tests added for this specifically: an unexpected error
propagates out of `triggerStartupSync()`, and no drain is attempted when
it does.

**Files changed:**
- `frontend/src/data/sync/syncTriggers.js` — new.
- `frontend/src/data/sync/syncTriggers.test.js` — new, 15 tests (13
  original + 2 from the broad-catch fix).
- `frontend/src/main.jsx` — sync chain construction, `syncDrainer`
  exposed through `AppContext`, both triggers registered directly.
- `frontend/src/contexts/AppContext.jsx` — JSDoc updated for the new
  `syncDrainer` context value; no runtime change.
- `frontend/vite.config.js` — added `syncTriggers.test.js` to the jsdom
  environment list (the connectivity trigger test needs real
  `window.addEventListener`/`dispatchEvent`), kept narrowly scoped to
  that one file rather than converting the whole suite to jsdom.

**Verification:** frontend suite progressed **931 → 944** (6D-1 through
6D-3) **→ 946** (the broad-catch fix), zero regressions at any step.
Backend Mongo-free held at **75/75**, unaffected — zero backend files
touched anywhere in Phase 6D. `git diff --check` clean throughout; every
touched/new file confirmed LF-only.

**What Phase 6D did NOT do, confirmed by this reconciliation pass rather
than merely asserted:** no login UI was built (the deferred seam remains
exactly that — documented, not implemented); no sync-status/recovery UI
was built (confirmed by grep — zero UI files reference `syncDrainer`/
`DrainResult`/sync status anywhere); no timers, polling, backoff, or
service-worker integration exist (confirmed by grep — the one remaining
hit is a test's scope-boundary assertion, not real code); no LWW/
`accepted` reconciliation was touched.

### Phase 6 roadmap reconciliation (post-6D) — findings, no implementation

Performed after 6D closed, to determine what genuinely remains before
deciding on any further Phase 6 work, rather than trusting stale external
issue numbering against the docs actually written during 6A–6D.

**Reversal convergence is fully closed, not remaining work.** Re-confirmed
directly against the 6B0 entry above: `CONFIRMED SUFFICIENT`, zero
implementation needed, the backend already derives `reversedBy`
server-side from `reversalOf` atomically. Any external tracking still
describing this as open is stale and should be closed as resolved, not
scheduled.

**Everything 6C's own "explicitly out of scope" list named has now been
checked item-by-item against actual 6D delivery** (see the table implied
by this cross-check): startup trigger, connectivity listener, and
composition-root wiring are all now done. Login-triggered drain, sync
visibility/recovery UI, and LWW/`accepted` reconciliation remain
genuinely open — each already correctly deferred rather than
accidentally dropped. Timers/polling/background sync/service workers
remain deliberately out of scope, unchanged.

**What remains, assessed by category rather than treated as one
undifferentiated backlog:**
- **Sync correctness** (does the synchronization model behave correctly
  under concurrent multi-device writes?): only LWW/`accepted`
  reconciliation. This is the one item never actually investigated to a
  verdict — unlike reversal convergence, which was investigated and
  closed, LWW has only ever been *flagged* as deferred since Phase 5F,
  never traced through actual source to determine whether it's even
  needed or what conflict model the existing backend/domain actually
  supports.
- **Application integration** (can a user actually see and interact
  with sync?): login-triggered drain (blocked on a login UI that
  doesn't exist) and any sync visibility/recovery surface (deliberately
  deferred since 6C-0's original planning — "only after reachability
  works, do not build a broad sync dashboard"). Both are real remaining
  work, but neither is a synchronization-*correctness* question — they
  belong to a different branch of concern than LWW, and mixing them
  into one investigation would blur that distinction.

**Decision, locked:** repair this documentation gap first (this entry),
then perform a dedicated Phase 6E-0 investigation into LWW/`accepted`
specifically — tracing the actual current backend model for what
`accepted` means today, whether real conflict detection exists anywhere,
and only then determining whether LWW is (a) unnecessary and can be
explicitly closed, (b) required but needs new backend surface, or (c)
required and achievable with existing primitives. No implementation
until that investigation produces a locked contract. Login-triggered
drain and any sync-visibility UI are explicitly held separate from that
investigation, to be scoped on their own terms later.

### Phase 6E-0 — LWW / `accepted` investigation — ✅ COMPLETE, contract locked

Investigation-only across five sub-passes (6E-0.1 through 6E-0.4, plus
this closing lock), no implementation, following the same
investigate-then-lock discipline as every phase boundary in this
project. Full narrative not reproduced turn-by-turn here; this entry
records the final locked contract and the key findings that produced it.

**Is LWW actually needed? Yes — settled, not a design preference.**
PRD §32 explicitly requires timestamp-based last-write-wins, with a
worked example comparing two devices' real action timestamps (10:03 AM
vs. 10:07 AM), not server-arrival order. Traced precisely through
`productService.js`'s current `upsert()`: zero conflict detection exists
today — `buildNextProductState()` merges the incoming payload
unconditionally onto whatever the current document is, and
`Product.updatedAt` is set only from the server's own clock, never read
or compared. **Today's actual behavior is last-write-wins by server
arrival order, not by client-side mutation time** — a real, materially
different (and per the PRD, incorrect) behavior from what's required,
not a theoretical gap.

**Field-level, not whole-document.** Because the Product upsert is
already PATCH-semantics (only fields present in the payload are
touched), two devices editing *different* fields of the same product
never actually conflict under existing merge logic. A genuine conflict
only exists when two payloads include the *same* field key with
different values. This narrows LWW to exactly the six
`TRACKED_FIELD_MAP` fields (`name`, `category`, `location`, `tags`,
`sellingPrice`, `archived`) — the same closed set that already produces
`ProductChangeEvent`s. Untracked fields (`photoRef`, `unitId`,
`lowStockThreshold`, `lowStockDisabled`, `marginOverride`,
`latestPurchaseDate`, `notes`) are explicitly out of LWW scope — no
`ProductChangeEvent` is ever produced for them, and PRD §32's example
concerns exactly the tracked-field kind of "metadata conflict."

**`Product` is the sole LWW authority; `accepted` is derived, never an
input.** Re-confirmed against `ARCHITECTURE.md`'s pre-existing "Metadata
conflict semantics" section (written before 6E existed): `Product[field]`
was already documented as "the *result* of applying LWW... not a
separate opinion," and `accepted` was already documented as mutable —
"if a later sync reveals an earlier-clock-but-later-arriving write should
have won, the sync layer... may flip `accepted` flags accordingly." This
investigation didn't invent the one-way authority principle; it found it
already locked in prior documentation and confirmed the actual
implementation doesn't yet honor it.

**`accepted` is computed at read time, not stored/reconciled.** The
strongest finding of this investigation chain: rather than storing
`accepted` and building a reconciliation mechanism to keep it correct
after the fact (which reintroduces exactly the staleness problem the
whole investigation was trying to solve), `accepted` can be derived
entirely from comparing each event's own `(timestamp, id)` against
`Product.fieldTimestamps[field].eventId` at the moment a
`ProductChangeEvent` is read/listed. This requires **no stored
`accepted` field at all**, **no reconciliation step**, and **no
cross-aggregate write from `productService` into the
`ProductChangeEvent` collection** — eliminating the entire class of
problem the earlier Model 1/2/3/4 proposals were trying to solve, rather
than picking the least-bad one among them.

**No `mutationId` needed.** Confirmed by tracing the actual call chain:
`buildChangeEvents()` already produces `ProductChangeEvent` objects
carrying their own `id` and `timestamp`, and this array (`changeEvents`)
is already a parameter of `productRepository.update()`, already in scope
exactly where `buildProductSyncEntry(product)` is called. No new
identifier needs generating anywhere — the two pieces of data a
transport representation needs (`timestamp`, `eventId`) already exist on
objects already available at the right point in the call chain.

**Duplicate-field-per-mutation is structurally impossible, verified, not
assumed.** `TRACKED_FIELD_MAP` is a plain object literal;
`Object.entries()` over it can never yield the same key twice; the one
and only call site of `buildChangeEvents()` is
`updateProductUseCase()`, not exported elsewhere. This invariant is
enforced by JavaScript object semantics, not merely by convention — but
is still explicitly covered by a focused test in 6E-1, per the review
practice of not trusting an invariant silently just because it currently
holds.

---

## Locked 6E contract

### Product schema addition

```
Product.fieldTimestamps: {
  [trackedFieldName]: { timestamp: string (ISO), eventId: string }
}
```

Added additively to the existing Mongoose schema (`default: {}`) — no
migration needed; existing documents simply have no entries until their
first post-6E mutation to a given field. **Legacy/missing entry for a
field means "no prior LWW state" — the first LWW-aware mutation to that
field always wins unconditionally**, the only sane interpretation of
"nothing to compare against."

### Product sync wire contract addition

```
payload: {
  ...product,   // existing shape, unchanged
  fieldMutations: {
    [trackedFieldName]: { timestamp: string (ISO), eventId: string }
  }
}
```

Only fields that actually changed in *this* mutation appear as keys —
matches `changeEvents`' own length (zero or more). Derived with a single
`Object.fromEntries()` over `changeEvents`, inside
`buildProductSyncEntry(product, changeEvents)` (signature gains a second
parameter — `changeEvents` is already available at its one call site
inside `productRepository.update()`, no plumbing needed above that
point). Neither the domain `Product` object, the domain
`ProductChangeEvent` object, nor either local Dexie table
(`products`/`productChangeEvents`) is touched — `fieldMutations` exists
only inside the `syncQueue` entry's `payload`, the same storage-layer-
only pattern already proven for `appliedQuantity`/`expectedCurrentQuantity`
(Phase 6A/6C-1).

### LWW algorithm (per tracked field present in an incoming Product
mutation's `fieldMutations`)

```
no existing Product.fieldTimestamps[field]  → accept unconditionally
incoming.timestamp  >  stored.timestamp     → accept
incoming.timestamp  <  stored.timestamp     → reject
incoming.timestamp === stored.timestamp     → atomic server write
                                                ordering decides (see
                                                "Equal timestamps" below)
```

"Accept" means: the field's value is applied to `Product`, and
`Product.fieldTimestamps[field]` is updated to
`{timestamp: incoming.timestamp, eventId: incoming.eventId}`. "Reject"
means: the field is excluded from this write entirely — every other
field in the same payload that independently passes its own comparison
is still applied normally (field-level, not whole-payload accept/reject).

**Implementation must be genuinely atomic**, not read-then-compute-then-
write. The current `productService.js upsert()` pattern
(`findOne` → compute in application code → `findOneAndUpdate` with a
plain `$set`) has a real read-then-write race window and cannot
correctly host this logic as-is — it must be restructured into a single
`findOneAndUpdate` using a MongoDB aggregation-pipeline update (array
form, not a plain update document), following the exact pattern already
proven correct in this codebase by `authService.js`'s refresh-token
rotation (`$cond`-based conditional field computation inside one atomic
write, no intermediate state observable by a concurrent request).
Fixing this race is a required, coupled part of 6E-1, not optional
cleanup.

### `accepted` — computed, not stored

`ProductChangeEvent.accepted` is **removed as a stored, required schema
field** and instead computed whenever events are read/listed:

```
accepted = (event.timestamp === Product.fieldTimestamps[event.field]?.timestamp
            && event.id === Product.fieldTimestamps[event.field]?.eventId)
```

No reconciliation mechanism exists or is needed, because nothing is
stored that could drift from the truth. This is a real, visible change
to the existing `ProductChangeEvent` schema/API contract (previously:
stored boolean, always `true`, insert-only; now: schema drops the field
entirely, `list()` computes it per returned event) — explicitly locked
here, not an internal implementation detail.

### Equal timestamps

Genuinely no principled tie-breaker exists. A UUID-string comparison
(`event.id`) was considered and explicitly rejected — mechanically
deterministic but semantically arbitrary, the same class of problem as
"server arrival order defeats the purpose of client-timestamp LWW,"
just relocated to a different field. **Locked behavior: whichever
write's atomic Mongo update happens to execute second at the database
level wins** — an acceptable, explicitly-documented ambiguity given
millisecond-precision timestamps and this app's realistic single-shop,
low-concurrency usage pattern, not a gap papered over silently.

### Idempotency — unchanged

`clientId` remains solely the identity of one sync-mutation *attempt*,
for retry-safety. It is not repurposed for LWW correlation in any way —
this was investigated and explicitly rejected early in this
investigation chain (Phase 6E-0.2), and nothing in the final locked
design needs it, confirming that rejection was correct rather than
merely convenient.

### Losing-device semantics — unchanged from 6E-0.1's original framing

| Concern | In scope for 6E |
|---|---|
| Detect stale mutation | ✅ |
| Record it as not-currently-accepted (via the computed derivation) | ✅ |
| Preserve the winning server Product state | ✅ |
| Prevent a stale mutation from overwriting the winner | ✅ |
| Automatically update the losing device's local state | ❌ |
| Pull/reconcile remote Product state | ❌ |
| Conflict UI | ❌ |

ShopStock has no pull/reconciliation mechanism today. A losing device's
local optimistic state remains stale until some future mechanism
(explicitly out of 6E's scope) reconciles it. This is stated plainly,
not implied.

### Proposed implementation decomposition (as locked in 6E-0; implementation status: see the note below)

```
6E-1a  Product schema — fieldTimestamps addition
6E-1b  Product sync payload — fieldMutations transport
6E-1c  Atomic per-field LWW update (productService.js upsert() rewrite)
6E-1d  ProductChangeEvent — remove stored accepted, compute at read time
6E-1e  Focused backend tests
6E-1f  Frontend producer tests (buildProductSyncEntry's new fieldMutations)
6E-2   Cross-boundary verification — newer/older/tied timestamps, different
       fields concurrently, same field concurrently, duplicate requests,
       retries, legacy Product, multiple changed fields in one mutation,
       Product/Event arriving independently
6E-3   Regression + documentation closure
```

> **Status note (added during Phase 7I; it replaces the sentence "No implementation
> has started. This entry is the lock; 6E-1 begins only on explicit go-ahead.",
> which described the state when 6E-0 closed and is no longer true).**
> Implementation evidence now exists in the repository: commit `cd815ea`
> (2026-09-16, `fieldTimestamps` and the sync entry structure), `eab403e`
> (2026-09-22, field-level timestamp-based LWW, labelled 6E), `1ef8f58`
> (2026-09-29, labelled 6F: reversal synchronization contract tests) and
> `255a831` (2026-09-30, labelled 6G: tracked-field authority rules and
> integration tests). `fieldTimestamps` / `fieldMutations` appear in the backend
> Product service and models, the frontend product repository and sync
> serialization, and the tests `productLwwConcurrency.test.js` (backend) and
> `syncEndToEnd.test.js` (backend).
>
> **This document has no entries for 6E-1 through 6E-3, 6F or 6G, and the
> decomposition above has not been reconciled against that work.** Which
> sub-steps were completed, whether 6E-2's cross-boundary scenarios and 6E-3's
> closure were done, and what the 6F and 6G labels cover are all **unverified**.
> Phase 6E is therefore **neither marked complete nor described as "not
> started": its status is UNRECONCILED** and needs a separate pass against the
> acceptance criteria locked above. The "no pull/reconciliation" statement above
> is a different matter and remains accurate (see the risks section).


## Phase 7 — UI/UX polish & rollout readiness — IN PROGRESS (7A–7G complete; 7H implemented, acceptance verified in emulation with limits; 7I implemented in slices, completion not declared)

> Naming note: this heading previously read "Dashboard + classification
> management UI". The Phase 7 issue roadmap (#17–#25, 7A–7I) is the
> current scope; dashboard/classification screens fall under it.

### Phase 7A (#17) — Design tokens and UI foundation — ✅ COMPLETE

Frontend-only. No page, routing, domain, data, sync or backend changes.

**Starting state (inspected):** no CSS existed anywhere in the frontend;
pages are unstyled semantic HTML (no classNames, inline styles or
hard-coded colors).

**Added**
- `frontend/src/styles/tokens.css` — single source of truth, CSS custom
  properties on `:root`, light theme only, no gradients, system fonts (no
  network font, offline-first). Covers: surfaces, text, borders, primary
  accent (`#2563eb`) + hover/active, selected, disabled, focus + focus-ring,
  success/warning/danger/info (solid/bg/fg/border), stock-normal/low/out
  (aliases of success/warning/danger), offline/syncing/failed, overlay,
  typography, 4px-based spacing scale (7 steps), radii, shadows, layout
  widths + mobile/desktop gutters, control heights (44px default), motion
  durations/easing (collapsed under `prefers-reduced-motion`), z-index
  layers, focus ring.
- `frontend/src/styles/base.css` — minimal global layer consuming tokens:
  box-sizing, body defaults, h1/h2, link color, control font inheritance,
  control height/border/radius, hover/active/selected (`aria-pressed`)/
  invalid/disabled states, global `:focus-visible` ring.
- Both imported once from `main.jsx`.
- `frontend/src/styles/tokens.test.js` — 116 tests: required token
  coverage, alias resolution, z-index ordering, reduced-motion collapse,
  no gradients, WCAG AA contrast for every defined semantic text/background pairing
  (4.5:1) and control/focus boundaries (3:1), `base.css` references only
  defined tokens and never removes outlines. Mutation-checked: weakening
  `--color-text-muted` makes the contrast tests fail.

**Deliberate non-goals:** no JSX primitives (`components/` is empty and
Issue #17 forbids a component library); no dark mode or `prefers-color-
scheme`; `index.html`/manifest `#0f172a` theme color left as-is; no
page-level styling (7B onward). Status colors are never intended as the
sole indicator: consumers must add text/icons.

**Validation:** frontend 38 files / 1088 tests pass (baseline 37 / 972 +
116 new); `vite build` passes; `git diff --check` clean; no `lint` script
exists in `package.json` (not added). One full-suite run showed a single
unidentified failure that did not reproduce in 9 further full runs
(5 with these changes, 4 on the untouched baseline).

### Phase 7B (#18) — Application shell, navigation and routes — ✅ COMPLETE

Frontend only (backend, domain, repositories, services and sync
untouched). Contract approved before implementation; decisions:
logout clears credentials but not local Dexie data; additive
`authManager.subscribe`; no `PageHeader` yet (no consumer until 7D+);
small not-found edits to the Detail/Form pages; no mobile bottom bar
while there is a single nav item; auth gate in scope (Issue #18).

**Route inventory** (`components/AppRoutes.jsx`, router-agnostic so the
composition is testable under `MemoryRouter`): `/` → redirect
`/products`; `/products`; `/products/new`; `/products/:id`;
`/products/:id/edit`; `*` → Not Found (inside the shell).

**Shell** (`components/shell/`): `AppShell` (layout route with
`<Outlet/>`), `PrimaryNav` (data-driven from `navItems.js`, prefix-match
active state with `aria-current="page"`, optional `end`), `AccountArea`
(Sign out), `SessionNotice` (auth-status messaging), empty
`NotificationRegion` and `SyncStatusSlot` mount points (real content is
7G). One `<nav>`; the mobile bottom bar is enabled only at 2+ items
(`MOBILE_BAR_MIN_ITEMS`, `data-mobile-bar`, CSS-hidden below that).
Only Products exists as a destination — no placeholder links.

**Auth presentation:** `hooks/useAuthSession.js`,
`components/AuthGate.jsx`, `pages/LoginPage.jsx`. See ARCHITECTURE.md
"Authentication in the UI (Phase 7B)". Login success calls
`syncDrainer.drain()` (the seam documented in `main.jsx`).

**Auth layer change (approved, additive):** `authManager.subscribe`;
the pinned public-API-keys test was updated to include it.

**Other:** `NotFoundState` (shared; message is the only `role="alert"`,
link outside it) used by `NotFoundPage` and by the Detail/Form
missing-product branches (text unchanged, plus "Back to Products").
`styles/shell.css` uses tokens only; `tokens.test.js` now also checks
`shell.css` for undefined tokens, gradients and removed outlines.

**Tests added (106):** subscribe (18), useAuthSession (16), LoginPage
(20), PrimaryNav (13), AppRoutes composition (24), AuthGate + shell
composition (10), page not-found links (2), shell.css token checks (3).
Mutation-checked (nav `end`, logout guard).

**Validation:** frontend 43 files / 1194 tests pass (baseline 1088);
`vite build` passes (SW `NavigationRoute` → `index.html`, so deep links
work offline); `git diff --check` clean; no `lint` script; all touched
files LF-only.

**Deferred:** (Dashboard/classification nav entries landed in 7C); page headers,
button→link conversion and page bodies (7D–7F); real notifications and
sync indicators (7G); full responsive/a11y pass incl. skip link (7H).
Hosting must rewrite unknown paths to `index.html` for deep links
(deployment concern, not changed here).

### Phase 7C (#19) — Dashboard + classification management — ✅ COMPLETE

Frontend only (backend, StockEvent semantics, Product LWW, sync queue and
auth untouched). Contract approved after investigation; see
ARCHITECTURE.md "Dashboard and classification management (Phase 7C)".

**Routes:** `/` Dashboard (replaces the redirect); `/classifications` →
`/classifications/categories`; `/classifications/{categories,locations,
tags,units}`. An unknown type falls through to the standard Not Found.
Nav is now Dashboard, Products, Classifications (3 items, so the 7B
mobile bottom bar is active).

**Added:** `domain/dashboard/dashboardSummary.js`;
`stockEventRepository.listRecent` + `stockEventService.getRecentActivity`;
`services/classificationService.js` (list/create/rename/archive/restore/
previewRemoval/removeWithFallback); `pages/DashboardPage.jsx`,
`pages/ClassificationsPage.jsx`, `components/ClassificationRemoval.jsx`
(existing inline `role="alertdialog"` pattern), `components/ResourceView.jsx`
+ `hooks/useAsyncResource.js` (extracted for three concrete consumers:
inventory section, activity section, classification list),
`components/classificationTypes.js`, `styles/dashboard.css`,
`styles/classifications.css` (tokens only).

**Minimal additive seam in existing code:** `ProductListPage` reads
`?q=` / `?stockStatus=` (see ARCHITECTURE); `productService` gained the
optional `stockStatus` filter; `main.jsx`/`AppContext` wire the new service.

**Tests (327 added in total):** dashboard domain; `listRecent` /
`getRecentActivity`; `classificationService` against real Dexie (all four
types, removal for category/location/tag, unit refusal, partial failure,
retry, archive-failure); the `stockStatus` filter (incl. agreement with
the dashboard summary); the list URL seam; `useAsyncResource`; the
dashboard page (derived values, per-section loading/empty/error/retry,
independent-section failure, navigation into the real Product List); the
classification page for all four types (list/add/rename/archive/restore,
removal confirmation, counts, cancel, partial failure, retry) plus
real-service integration; routing/nav (new routes, invalid type, active
states); token-contract coverage for the new CSS. Mutation-checked:
archive-on-failure, product-field selection, dialog-on-failure, dashboard
archived exclusion.

**Existing tests changed (legitimately invalidated by the new root and
nav):** only in `AppRoutes.test.jsx` — the `/` redirect test, the
redirect-history test (now the `/classifications` redirect), the default
bottom-bar assertion (now true with 3 items), and the active-nav and
unknown-route lists, all asserting at least as much as before. Existing
`ProductListPage` and `productService` tests are unchanged and pass as-is.

**Validation:** frontend 48 files / 1521 tests pass (baseline 43 / 1194);
`vite build` passes; `git diff --check` clean; all touched files LF-only;
no `lint` script.

**Deliberately not done:** inventory cost/profit/total units, charts, sync
metrics, default seeding, duplicate-name rules, `isDefault` behavior,
optional product archival during removal, currency symbol (Issue #19 does
not require one), any Product List redesign (7D), detail/forms (7E/7F),
notifications (7G).

### Phase 7D (#20) — Products list / search / filter — ✅ COMPLETE

Frontend + one repository-level tooling file. Backend, repositories,
`productService`, the search domain, sync, auth, LWW and StockEvent
semantics are untouched. Contract approved after investigation; see
ARCHITECTURE.md "Products list (Phase 7D)".

**Presentation:** `ProductListPage` restructured — a `Products` heading and
an Add Product link (→ `/products/new`) that always render, with the search
and filter controls; loading and errors affect only the list area. Product-
load failure shows a friendly message, the underlying detail, Try again and
a Go to Dashboard link (search still works if the plain list failed).
Search failure keeps the query and filters and offers Try again. Closest
matches are labelled when a text query has no exact match; "Searching…" no
longer flashes "No products match". Filter groups with no options are not
rendered; locations/tags are native checkboxes styled as chips (tick + weight
+ tint, not color alone); an active-filter count summary sits beside the
existing Clear filters and the `Showing … only.` sentence.

**Added:** `domain/product/productOrdering.js` (name order for browse and
filters-only results; text-query relevance order untouched),
`components/ProductRow.jsx` (real link row: name, quantity, text status;
shared by browse, results, closest and related), `styles/products.css`
(tokens only), an optional additive `showDetail` prop on `ResourceView`,
and root `package.json` (see below).

**Deliberately not done:** unit and classification names on rows (a Product
holds only ids; no lookup layer added — revisit after 7F), per-row
`role="status"` change (pinned by tests; 7H), URL write-back, pagination,
any search/filter/service/repository change, forms, detail, notifications.

**Existing tests:** every existing `ProductListPage` test passes unchanged
(47 + the 9 seam tests from 7C).

**Tests (+62, 1521 → 1583; 48 → 51 files):** ordering (14), `ProductRow`
(15), `ResourceView` (5), 26 new page tests (header/navigation, controls
during load/failure, retry, ordering, closest/exact/no-match, searching
state, search retry, stale-response protection, filter presentation), and
token-contract coverage for `products.css`. Mutation-checked: browse sort,
relevance order for text queries, search retry.

**Root verification command:** `npm run verify` (root `package.json`,
`"private": true`, no dependencies, no workspaces) runs frontend tests →
backend tests → frontend build → `git diff --check`, stopping at the first
failure; each stage is also its own script (`verify:frontend`,
`verify:backend`, `verify:build`, `verify:diff`). Documented in README.md.

**Validation (this sandbox):** frontend 51 files / 1583 tests (three
consecutive full runs); `vite build` passes; `git diff --check` clean;
backend Mongo-free subset 75 tests / 20 suites / 0 failures. The backend
integration tests (`mongodb-memory-server`) cannot run here because the
sandbox blocks `fastdl.mongodb.org` (403), so `npm run verify` was observed
to execute stage 1 (passed) and begin stage 2, but its backend stage was not
completed in this environment; run it locally for a full result.

**Finding (pre-existing, not fixed): flaky `stockEventService` history
test.** `getHistory › returns events in recordedAt ascending order` failed
2 of 12 isolated runs (~17%). The test records an ADD and a REMOVE back to
back; both can share a millisecond `recordedAt`, and the repository's order
then falls back to the random UUID primary key, so ADD/REMOVE can swap. This
is the previously unidentified one-off failure noted during 7A. It is
unrelated to 7D (the file is untouched) but makes `npm run verify`
non-deterministic. Candidate fix, for review: a deterministic secondary
order for same-timestamp events (and/or a test that does not depend on it).

### Backend test tooling fix (after 7D): first-run MongoDB binary race

A full backend run on Windows reported 354 tests, 333 pass, 21 cancelled — all
of `locationRoutes.test.js` — with `Cannot unlock file ...\8.2.6.lock, because
it is not locked by this process`. Cause: eleven test files each start their
own `MongoMemoryReplSet` in parallel processes; on a machine where the binary
is not cached they all try to download it at once, and
`mongodb-memory-server`'s download lockfile can be double-acquired under
contention, so the loser throws inside its `before` hook and every test in
that file is cancelled. It only happens until the binary is cached, and is
unrelated to the application code.

Fix: `backend/package.json` gains `"pretest": "node tests/helpers/ensureMongoBinary.js"`.
It obtains the binary once, in one process, before `node --test` starts; with
the binary cached the library never takes the download lock, and if it cannot
be obtained the run fails fast with a clear message. Verified here: fail-fast
without network (1 s, no tests started) and the cached path (exit 0, no lock
or download activity). The Mongo-backed tests themselves could not be run in
this sandbox (no access to `fastdl.mongodb.org`).

### Phase 7E (#21) — Product detail / stock / history / reversal — ✅ COMPLETE (pending review)

Frontend only. Backend, repositories, `stockEventService`, `productService`,
the cost/pricing domain, reversal accounting, sync, auth and LWW are
untouched; see ARCHITECTURE.md "Product detail (Phase 7E)". The page already
worked (Phase 3); 7E redesigned and hardened it and fixed two real defects.

**Fixed (existing defects):**
- The **latest-known-cost prefill never appeared on the first open** of Add
  Stock (PRD §11.1): the form read the cost from state before it had loaded.
  Now it applies when it resolves, never over user input (including a
  deliberately cleared field), and ignores a stale result from an earlier open.
- The **purchase date was blank** although the service defaults to today; it
  is now prefilled.
- The page **blanked to "Loading…" after every stock operation**; it now
  reloads in place.
- Decimal quantities could be **blocked by the browser's native number
  validation** (no `step`); inputs now use `step="any"`.

**Implemented:** persistent header (Back to Products, name, Edit Product as a
real link, stock-status text label, selling price when set); product and
history as independent resources with loading / friendly error + detail /
Try again (a history failure leaves the product and stock controls usable);
newest-first history with time, purchase date, cost, comment, clamped-removal
note and Reversal / Reversed labels; Reverse shown only where `canBeReversed`
allows, disabled while one is in progress; one stock form open at a time with
`aria-expanded`; form-level validation errors linked to the inputs with
`aria-describedby`; a page-local undo notice with a persistent polite live
region and a Dismiss button (Undo is still the real `reverseEvent`).
Added `domain/stock/historyDisplay.js` and `styles/product-detail.css`
(tokens only).

**Deliberately deferred by decision (documented scope boundaries):** cost and
margin (the cost projection counts an ADD that was later reversed; no margin
basis is specified), unit and classification names (a Product holds only ids;
no lookup layer), Product Change History (no read path exists), a global
notification system (7G), and the accessibility sweep (7H).

**Existing tests:** all 17 pre-existing `ProductDetailPage` tests pass
unchanged.

**Tests (+82; 1583 → 1665; 51 → 52 files):** history display helpers (23);
57 new page tests (product states, loading / error / retry / not-found,
independent history failure, no blanking on reload, the three prefill
regressions plus date prefill, decimal input, validation linking, add and
remove flows incl. over-removal, undo notice incl. Dismiss-is-not-a-reversal
and the ~5 s expiry, history ordering and metadata, reversal eligibility,
service refusal and in-progress state); token-contract coverage for the new
CSS. Mutation-checked: prefill vs typed cost, stale prefill, Dismiss, history
order, reversal eligibility, date prefill.

**Validation (this sandbox):** frontend 52 files / 1665 tests (three
consecutive full runs); `vite build` passes; `git diff --check` clean;
`npm run verify` runs the frontend stage (passes) then stops at the backend
stage's MongoDB pre-download (`403` from `fastdl.mongodb.org`, the known
sandbox restriction), so the later stages were run individually; the
backend's Mongo-free subset passes (75 tests / 20 suites).

**Known, unrelated (not touched):** the flaky `stockEventService` history
ordering test (same-millisecond `recordedAt` ties), documented under 7D.


### Phase 7F (#22) — Product create/edit form — ✅ COMPLETE 

Frontend only. Backend, domain, services, repositories, sync, auth and LWW are
untouched; see ARCHITECTURE.md "Product form (Phase 7F)". Scope stayed
deliberately limited to Product `name` + `notes` (Issue #22: no new fields,
no validation or service changes).

**Fixed (existing defects):**
- Saving an **untouched** edit still wrote: it bumped `updatedAt` and queued a
  product sync entry.
- Opening a **photo-only** product (name `null`) and saving produced a false
  `null -> ""` name ProductChangeEvent.
- Names were stored untrimmed, so surrounding whitespace counted as a tracked
  change.
- A raw repository exception message (e.g. the quantity-mutation error) could
  reach the user on a failed save.

**Behavior:**
- Create submits `{ name, notes }` through `productService.createProduct()`
  with the name trimmed.
- Edit builds a dirty-only patch against the loaded snapshot and sends only the
  changed fields to `updateProduct(snapshot, patch)`. An empty patch performs
  no write, creates no ProductChangeEvent, queues no sync entry, and navigates
  to the detail page.
- Name comparison trims whitespace and treats null / undefined / empty /
  whitespace-only as "no name"; missing and empty notes compare equal.
- Create success goes to `/products/:newId`; edit success to `/products/:id`.
  Cancel is `/products` in create mode and `/products/:id` in edit mode.
- Edit loading uses `ResourceView` / `useAsyncResource`; a missing product uses
  `NotFoundState`; a load failure shows a friendly message with Try again.
- Save failures keep the entered values and show a friendly message without
  raw exception text. Domain validation messages remain user-visible and are
  associated with the name input.
- The form remains a UI adapter: domain validation, change-event construction,
  repository persistence/sync and backend LWW remain their existing
  authorities.

**Deliberately not done:** classification, pricing or photo fields, initial
quantity, notifications (7G), the accessibility sweep (7H), a discard-confirm
dialog.

**Verification (this sandbox):** frontend 52 files / 1688 tests; `vite build`
passes; `git diff --check` clean.


### Phase 7G (#23) — Sync / offline observability and friendly errors — ✅ COMPLETE

Frontend only. 7G is an observability phase, not a sync-architecture phase:
see ARCHITECTURE.md "Sync status and error presentation (Phase 7G)". Phase 6
behavior is unchanged, and the backend, domain, services, repositories and
the Dexie schema are untouched.

**Problem:** writes are local-first, but the user could not distinguish local
success from sync state. The shell's `NotificationRegion` and `SyncStatusSlot`
were empty mount points, `syncDrainer` had no UI consumer, and `DrainResult`
was discarded. Separately, the Products list and Product detail still showed
raw `err.message` text in several places.

**Built:**
- A read-only `syncStatusObserver` (Dexie `liveQuery`) exposing only
  `{ pendingCount, failedCount }`, wired as `syncStatus` through `AppContext`.
  `pendingCount` = pending + processing (a claimed row still has to sync).
- `useSyncStatus` (browser `online` / `offline` events plus the counts) and a
  `SyncStatusIndicator` inside `SyncStatusSlot`, now a persistent polite live
  region. States and wording: Offline, Sync status unavailable, Needs
  attention, Pending; nothing when idle. Precedence offline > attention >
  pending > idle when observation is healthy; offline > unavailable after an
  observation failure. State is always in words; the indicator has no actions.
- Friendly errors: raw exception text no longer reaches the Products list (load
  and search) or Product detail (load, history, stock add / remove /
  over-removal check / reversal). The raw error is logged. Domain validation
  messages are unchanged. Retry and preserved input behave as before.

**Correction found in review (logged, not silently rewritten):** the first
implementation turned an observation error into "no counts", which rendered as
idle, so a failed read looked like an empty queue. Fixed with an explicit
`unavailable` state: counts become `null` (unknown, never 0), the state clears
only on a real later reading, and offline still outranks it. Dexie's
`liveQuery` was checked and keeps its subscription after an error (4.4.4); the
design does not rely on that.

**Decisions (explicitly NOT done):**
- No notification framework / provider / store, and no generic success toasts
  (navigation, the stock undo notice and page-local notices already cover
  success feedback).
- **No drain after a local mutation.** The trigger set (startup, `online`,
  login) is a Phase 6 decision; changing it is a sync-lifecycle change, not a
  presentation one. Consequence: an online user can see "Pending" until
  reload, reconnect or re-login.
- No retry or recovery for `failed` entries, no `attempts` / backoff changes,
  no per-entry detail UI. "Needs attention" is a visible, non-interactive
  count.
- No 7H accessibility sweep and no 7I visual consistency pass.

**Known limitations:** `offline` is a browser hint, not proof the backend is
unreachable; `unavailable` persists until the next queue change produces a
reading; `SessionNotice` and the sync indicator can both show when the session
is `limited` and the browser is offline; `ResourceView`'s `showDetail` prop is
now unused (kept, tested, additive). Effects of a permanently rejected entry on
later dependent entries were not characterized (Phase 6).

**Verification (this sandbox):** frontend 55 files / 1741 tests; `vite build`
passes; `git diff --check` clean; changed files LF-only. Mutation checks
covered the pending + processing count, the precedence order, the pending
threshold, the unavailable state (not idle, cleared only by a real reading,
below offline, above attention, no stale counts, not hidden by the indicator),
and the removal of raw error text.

**Browser verification (recorded during 7I, 2026-10-31 to 2026-11-02, preview
build in Chrome/Brave device emulation).** The offline indicator appears and its
wording is understandable; going back online syncs and the indicator clears;
reloading while offline still opens the app with its data; signing out with
unsynced changes and signing back in pushes the pending changes (consistent with
the "no drain after a local mutation" decision above: the queue drains at
startup, on `online` and on login). A headless Chromium run against a mocked
backend that answers every sync request with 503 showed the Pending banner
counting queued events (10 after seeding four products). **The two remaining states were
exercised later (H):** with the mocked backend answering every sync request with
a permanent 422, a reload shows "Needs attention 79 changes couldn't be synced."
and none of the server's own error text; with the queue read forced to fail
(IndexedDB fault injection), the indicator reads "Sync status unavailable.
Changes are still saved on this device." (An injected `AbortError` did not surface
this state because Dexie's live query retries on it; that was an artifact of the
injection, not app behavior, and an `UnknownError` was used instead.)


### Phase 7H (#24) — Responsive layout and accessibility — ✅ IMPLEMENTED; acceptance verified in emulation (limits below)

> **Provenance.** No PROGRESS entry was written when 7H landed. This entry is
> reconstructed from the commit history (`d0e0767` to `99b0ef3`, 2026-10-10 to
> 2026-10-29), the changed files, the test files, and the manual browser checks
> recorded under 7I. It states what the code and tests show, not intentions.

Frontend only; no backend, domain, service, repository, sync or auth change.

**Built (from the commits and files):**
- App shell accessibility and navigation semantics; route-aware document titles
  (`routeTitle`, `useDocumentTitle`, `documentTitleRegistry`) and a route-change
  hook (`useRouteChange`).
- A top-level `AppErrorBoundary` with a recoverable fallback ("Reload ShopStock",
  "Go to Dashboard"), later hardened against hostile error objects.
- Focus management on the Product detail page (stock forms, undo, reversal) and
  in the classification dialogs (Escape, focus return), plus Login and Product
  detail validation feedback.
- Fixed-chrome clearance: `useFixedChromeInsets`, undo-notice clearance, viewport
  tokens and root scroll-padding, so focused content and the undo notice clear
  the header and bottom navigation.
- Touch targets: `.touch-link` for standalone links (44px minimum) and the
  `ProductRow` changes.
- Reflow at 320px and with enlarged text: bottom navigation, header and login
  card.

**Automated coverage (jsdom CSS-contract tests in `styles/`):** `touchTargets`,
`responsiveReflow`, `viewportClearance`, and `tokens` (WCAG AA contrast and
`prefers-reduced-motion`). **These pin rules; they do not prove rendered layout.**
Rendered behavior is verified only by the browser checks below.

**Acceptance against Issue #24** (kept separate from #25; evidence: **U** = manual
browser checks by the project owner, **H** = headless Chromium run by Claude on a
mocked backend, **T** = automated tests, **S** = source inspection):

| Area | Status | Evidence |
|---|---|---|
| Responsive across phone, tablet, desktop | PASS (emulated viewports) | U/H: dashboard, product list, product detail, login, error fallback (320-1280px). H, added: product form (new and edit), Add and Remove Stock forms and the product list with filters at 320 and 375px; the same screens plus the dashboard and classification screens at 768 and 1280px. No real devices. |
| No horizontal scroll or clipping | PASS | U: none at the widths checked. H: none on the product form, edit form, Add/Remove Stock forms, list, classification and detail screens at 320 and 375px, nor on those screens plus the dashboard at 768 and 1280px. One 375px clip of the error fallback card was reported once as a **historical observation**; it was **not reproducible** in a forced-error run at 320-600px (card inset 16px each side, no scroll), including a load-wide-then-shrink resize. Cause unknown; it is not treated as evidence of a persistent defect. |
| Touch targets, filters, navigation not dominating the phone | PASS | T, U. H audit at 320/375px (and 768px for the screens listed above): every button, input and link on the product form, edit form, Add/Remove Stock forms, product list with filters and the Tags screen is at least 44x44px; filter chips are 44px high. |
| No fixed-height panels, no dense tables | PASS | S: no `<table>`; only a 1px utility and one `height: 100%`. |
| Headings, labels, names | PASS within these limits | U: the owner's check offered a screen reader or the browser accessibility tree and did not record which was used; Lighthouse accessibility audit (scores not recorded). H: browser accessibility-tree inspection, which gives the dashboard links unique names. **No real screen-reader verification is claimed.** |
| Keyboard, visible focus, tab order, dialog focus, Escape | PASS | U; H for the dashboard-to-Add-Stock keyboard flow. |
| Contrast | PASS | T (token contrast); U (Lighthouse). |
| No colour-only meaning | PASS | U: status pills carry text. |
| Reduced motion | PASS | T/S: `prefers-reduced-motion` block in `tokens.css`. |
| Hover, active, disabled states | PASS | U (primary buttons). |
| Validation/error styling, pressed/selected, layout jumps | PASS (H), with one gap | Product form with no name or photo: a `role=alert` message with `aria-invalid` and `aria-describedby` on the field, inside the viewport at 320px. Add Stock with empty or zero quantity: an alert. Removing more than is available: the warning "Only N units are currently available. Remove M anyway?" (naming the real amounts) with Cancel and Continue. Filter chips are native checkboxes: they toggle, the selected chip differs in background and border colour, and a 2px focus outline shows. Navigation marks the current page with `aria-current` at 375, 768 and 1280px. Cumulative layout shift on load is 0 on the dashboard, product list, product detail and classification screens. A synthetic click that opens the Add Stock form measured 0.07 (content below moves down by design); browsers exclude shifts that follow real user input, so this is not a load-time defect. **Not assessed:** where focus lands after a validation error (the test clicks were synthetic). |
| Link audit | PASS | S: every internal target matches a route; no dead hrefs. U: nav, back link, "Reload ShopStock" and "Go to Dashboard" work. |
| Fallbacks: unknown route, empty data, offline, auth required, unexpected UI failure | PASS | U (and H for the forced error). |
| Fallbacks: missing product, history failure, save failure | PASS (H) | Missing product (also its edit route): "Product not found." alert with a Back to Products link. History failure (stock-event reads forced to fail): the product still shows and a history-specific alert with Try again recovers it. Stock save failure: "We couldn't save that stock change. What you entered is still here...", the form stays open with the typed quantity, and saving again after the fault clears succeeds. Product form save failure: the name is kept; same recovery. No raw error text appeared in any of them. |
| Fallbacks: search failure, list failure, sync failure | PASS (H) | List failure: "Couldn't load your products." with Try again, which recovers. Search failure: "Couldn't run that search. Your search and filters are kept." with Try again, which returns the results and keeps the query. Permanent sync rejection and an unreadable queue: see the 7G addendum. |
| Component tests plus manual viewport verification | PASS (emulated viewports) | T (2092 frontend tests at `e2b2c73`); U and H as above. |
| No business-functionality change | PASS | S. |

**Method and limits of the headless runs (H).** Headless Chromium 153 driven by
Claude against a mocked backend (same-origin `/api/*` answered by the test
harness), on a profile seeded through the real UI. Failures were produced by
forcing IndexedDB `objectStore` access to throw for a chosen store and mode, and
permanent sync rejection by answering 422. These are emulated viewports and
synthetic clicks, **not real devices or a real screen reader**. The test data
contains some mangled item names from a harness text-entry bug; they are test
data, not app behavior. The scripts are not committed.

Phase 7H's acceptance rows are now all PASS **within those limits**. Still not
covered: real devices, a real screen reader, recorded Lighthouse scores (reported
as passing by the owner, numbers not captured) and focus handling after a
validation error. Whether that is enough to call 7H complete is the owner's
decision.


### Phase 7I (#25) — Final visual consistency and rollout-readiness audit — 🟡 IN PROGRESS (slices A-D and #56 implemented; acceptance NOT closed)

Frontend only, except one adjacent backend change (CORS, below). No domain, API
contract, sync, auth or persistence behavior changed by any UI slice.

**Method.** Slice 1 was a read-only audit (findings F-01 to F-09, later N-01 to
N-07). Evidence is labelled **U** (manual browser checks by the project owner on
the preview build, 2026-10-31 to 2026-11-02), **H** (headless Chromium driven by
Claude against a mocked backend; not a real device), **T** (automated tests) and
**S** (source inspection). Passing tests were never treated as browser evidence.

**Delivered (all on `master`):**

| Commit | Change |
|---|---|
| `5224de1`..`25db0b4` (PR #48) | Shared `.primary-action-link` for the Dashboard and Products "Add Product" links. |
| `fc0efdb` | Shared `.primary-action` button class replacing three one-off rules (login, product form, error fallback); Add/Remove Stock Save buttons now primary. Closes F-01, F-02, F-03. |
| `0e2edf1` | **Backend, outside the frontend-only 7I rule:** `CORS_ORIGIN` is now a validated comma-separated allow-list (`corsOrigins: string[]`), so the dev server and the preview build can both be allowed. Closes N-01. |
| `e63a88c` | Classification-removal failures no longer show raw error text (fixed wording per product, technical detail to `console.error`); long product names truncate with a shared `.text-truncate` ellipsis (CSS, not a character cut; the full name stays in the DOM and the accessible name); dashboard attention rows made consistent. Closes F-05, N-03. |
| `ec83096` | "Recently updated" rows are two lines (name, then a quiet detail line; the colon is visually hidden but kept for assistive technology); the product detail heading steps down below 48rem. Closes N-05. |
| `e2b2c73` | Contextual **Add stock** link on each out-of-stock and low-stock dashboard row (#56): see the decision below. |

**Findings ledger.**
- F-04 (destructive styling): **not applicable.** Removal, archive and stock
  removal are all recoverable and no permanent-delete control exists, so red
  styling would imply an irreversibility the app lacks. No `.danger-action` was
  added. **Visual hierarchy, assessed in a rendered view (H, 320 and
  1280px):** the removal confirmation is an inline card in the list (not a modal);
  Cancel and "Remove category" are identical in style (both default secondary
  buttons, 44px high, same weight and colour). There is **no evidence this
  confuses users**, so no change is recommended; making them differ is an owner
  decision, and a destructive colour would still be wrong because the action is
  recoverable. At 320px the two buttons wrap and the second appears to start
  slightly to the right of the first (visual observation, not measured).
- F-06: `ResourceView`'s `showDetail` option is unused (kept, tested): latent only.
- F-07 (reload flash after a mutation): **not applicable by source**; reloads keep
  the previous data and set `isReloading`.
- F-09 (toast placement, validation layout): toast placement and focus verified
  (U); validation layout verified (H). F-08 (secondary button drift): not
  assessed.
- N-02 (manifest icons): `public/icons/` is empty and the preview serves
  `index.html` for the icon URLs, so PWA install and the manifest icon fail.
  **Open (Phase 8 candidate).**
- N-04 (product form): see the risks section below.
- N-06: on wide screens the header column is wider than the content column, so
  their left edges do not align (`--layout-width-wide` vs `--layout-width-content`).
  P3, **open**, design call.
- N-07: error-fallback card clip at 375px: **not reproducible** (see 7H).
- N-08: classification item rows have no consistent shape. The name, Rename,
  Archive and Remove flow inline, so the buttons' left edges vary with name length
  at every width (Tags screen: Rename starts at three different x positions at
  320, 375, 768 and 1280px; at phone widths row heights vary, 88px and 112px).
  Functional, no overflow, touch targets pass. P3, **open**, not changed; a
  candidate for the two-line row pattern used on the dashboard.

**Decision: Add stock navigation intent (#56).** Opening Add Stock for a specific
product from the dashboard needed a navigation contract the app did not have: the
Add Stock form opened only through a button's `onClick`, and no page read router
state, a hash or a query parameter. The chosen contract is **React Router
location state** `{ openAddStock: true }` (module `navigation/addStockIntent.js`):
not a URL parameter, so it leaves no query string or hash and is not a bookmarkable
workflow. The product page consumes it **once**: only after the product has
loaded (a missing product or a load error opens no form), guarded by the location
key, then cleared with a replace-navigation so refresh and Back/Forward never
reopen the form; focus moves to Quantity after the form renders. The link only
navigates. The stock change is still made, queued and undoable through the
existing `stockEventService.addStock` path. The link is a sibling of the name link
(never nested), with a unique accessible name ("Add stock for <product>") that
still contains the visible text.

**Not done (explicitly):** no destructive-action class, no dark mode, no
notification framework, no change to sync triggers, no product-list Add Stock
action, no stock picker on the dashboard, no change to the sync, auth or domain
layers.

**Verification at `e2b2c73` (this sandbox):** frontend 71 files / 2092 tests
passing; `vite build` passes; backend Mongo-free set (8 of 19 files) 94 tests
passing. **The 11 Mongo-dependent backend files cannot run here (no MongoDB
binary) and must be run locally; they were not run for this entry.** Mutation
checks covered each #56 constraint (focus request, state clearing, load wait, the
link carrying the state, the unique name suffix, and the one-shot guard, which
first escaped its test and got a dedicated one). A test also caught a real
accessible-name defect ("Add stockfor Dettol" when the space sat inside the hidden
span).

**Browser verification (H, 320/375/768/1280px):** no horizontal scroll; every
attention row inside the viewport, equal height (88px), name above and status plus
action on one line; action links 79x44px; Tab order name, action, "View all" per
row; Enter on the Parle-G link opens Parle-G with the form open and focus in
Quantity, no query or hash, `history.state` cleared; arriving queued no stock
event, saving queued exactly one; Back then Forward does not reopen the form; the
name link arrives with the form closed; the whole flow works offline; Undo creates
a compensating reversal and preserves the original. **U:** Slice C and D layouts at
320-816px, the login network-failure message, and the items listed under 7G and 7H.

**Acceptance against Issue #25:**

| Criterion | Status | Evidence |
|---|---|---|
| Consistent primary, secondary and status presentation; shared primary action | PASS | T, U. |
| Long names and dashboard rows do not break layout | PASS | U (dashboard, list, detail), H. |
| Login network failure is not shown as invalid credentials | PASS | U ("Can't reach the server..."). |
| Friendly classification-removal error | PASS | T (`e63a88c`). H: the actual F-05 path, a product update failing during a removal, was exercised in a real browser by seeding a product's `categoryId` directly in IndexedDB (the UI cannot assign one yet) and forcing that product write to fail: the dialog lists "Parle-G: couldn't be updated." with the fixed wording, no underlying error text, the detail goes to the console, and Try again finishes the removal once the fault clears. |
| Loading feedback clear without animation | PASS | S: every call site has a specific message. The owner finds it plain: a preference, not a defect. |
| Dashboard Add Stock action (#56) | PASS (implemented and verified as above) | T, H. |
| Failure states have useful recovery | PASS | U/H: error fallback; H: list, search, history, stock save, product save, permanent sync rejection and unreadable-queue states, missing product and unknown route each show a clear message and a working way forward. |
| No dead links or placeholders | PASS | S. |
| Offline, sync and auth states understandable | PASS | U. |
| Notifications consistent | PASS | U: the stock Undo notice. H (headless Chromium, 375px): on all four classification screens, add, rename, archive and restore each show exactly one `role=status` notice, as do removals on categories, locations and tags (units offer no Remove), at the same position (a fixed offset below the form) on every screen and for every action. The removal notice was exercised **without** any assigned products, so it does not depend on classification assignment. The affected-products wording ("Removed “X”. 1 product was updated.") was also seen, but only by seeding a product's `categoryId` directly in IndexedDB; it cannot be reached through the UI because nothing can be assigned yet. |
| Responsive and accessibility checks | PASS (emulated viewports) | See 7H. |
| Frontend tests pass | PASS | 71 files / 2092 at `e2b2c73`. |
| Backend regression green | PARTIAL | Mongo-free set passes; Mongo-dependent files must run locally. |
| No domain, sync or auth change from UI work | PASS | S. |
| `docs/PROGRESS.md` updated for 7G, 7H, 7I | PASS (this entry) | |

**Phase 7 is not declared complete.** The acceptance rows are now PASS within
the stated limits, but these remain open or unwaived: backend verification (the
11 Mongo-dependent files must run locally); real devices and a real screen reader
not tested; Lighthouse numbers not recorded; N-02, N-06 and N-08; and the
product-level risks below. Completion is the owner's decision once each is
resolved or explicitly waived.

**Browser verification, second pass (H, 2026-11-03).** Classification screens
(categories, locations, tags, units): add, rename, archive, restore and remove
with one notice each at the same position; the removal dialog opens, Escape closes
it and returns focus to the Remove button that opened it; a forced archive failure
shows "...couldn't be archived. Try again to finish." with no raw error text, the
technical detail goes to the console, and Try again completes the removal once the
fault clears. **That is an archive failure, adjacent to F-05, not the F-05
path itself** (the archive error text was never rendered, before or after the
fix). The F-05 path, a product update failing during removal, was exercised
separately on a seeded product; see the acceptance row. Plus the
validation, chip, fallback, sync-state, phone-width and tablet/desktop results in
the 7H table.

**Observations (not changed).** The product page renders "Quantity: N" with the
status badge directly after it and no whitespace in the DOM (spaced visually by
CSS), so a screen reader may read "4Low Stock" as one word (P3, unverified with a
real screen reader). Browser API calls took about 2 seconds each against the
developer's backend in one session (cause unknown; not investigated; the app
is local-first so the UI does not wait on them). The dashboard's "Go to Dashboard"
fallback link is a plain anchor (full reload). Archived products on the product
detail page have no special handling.


## Open product-level risks and phase decisions (not part of Phase 7)

These were found or confirmed during 7I. **None is implemented or scoped here;
each needs an explicit decision.**

1. **No pull / reconciliation: a new device sees an empty shop.** Confirmed from
   three sources: Phase 6E states "ShopStock has no pull/reconciliation mechanism
   today" (above); the frontend sends only `PUT` sync requests and never fetches
   remote data (no `GET` anywhere in `data/sync` or `auth`); and a fresh browser
   profile that signed in to an account with eight products showed "No products
   yet" on the dashboard. Consequences: a second phone or family member's device
   starts empty; clearing browser storage loses local data that the server holds
   but the app cannot restore; this conflicts with the intent of PRD §34-35 (a new
   device authenticates, then accesses the shop data). **Decision needed:** a
   separate phase for pull / initial sync and reconciliation, ahead of or inside
   Phase 8. Do not fold it into UI work. The project owner tracks inbound sync as GitHub
   issue #39 (high priority); its text was not available when this entry was
   written.
2. **Product-form completeness is unscheduled.** 7F deliberately limited the form
   to name and notes. Nothing currently owns classification pickers, unit, selling
   price and margin, low-stock threshold, photo upload/capture and initial
   quantity. Consequences seen in testing: classifications can be created but
   never assigned (so removal and archive dialogs only ever affect zero products,
   the removal path that updates assigned products cannot be reached through the UI
   (it was exercised only by seeding data directly),
   and the list filters cannot be exercised with real data); every new product
   shows as Out of stock until stock is added; no price or profit totals are
   possible. **Decision needed:** a new phase (for example 7J) or an insertion
   before Phase 8.
3. **Phase 6E is UNRECONCILED.** The section described the LWW work as "not
   yet started", but `fieldTimestamps` / `fieldMutations` code and commits
   labelled 6E, 6F and 6G (2026-09-16 to 2026-09-30) are in the repository, and
   this document has no entries for 6E-1 onward. The false sentence was replaced
   with a status note (see the 6E section); completion was **not** assumed:
   whether 6E-2, 6E-3, 6F and 6G met their acceptance criteria is unverified.
   It needs a separate reconciliation pass against the commits and tests.
4. **Deployment configuration is partly undocumented.** The backend's
   `CORS_ORIGIN` contract is documented in `backend/.env.example`; there is no
   frontend `.env.example` for `VITE_API_BASE_URL`, and the repo has no deployment
   or CI configuration.

### Issue #41 — drain the sync queue after a local mutation

**Problem.** `syncDrainer.drain()` was called only at authenticated startup, after a
successful login, and on the browser's `online` event. Nothing called it after a
local mutation, so a signed-in, online user's changes stayed in the queue ("Pending N
changes waiting to sync") until the next reload or reconnect.

**Fix.** `frontend/src/data/sync/syncMutationTrigger.js`, registered once in
`main.jsx`: a Dexie `creating` hook on the `syncQueue` table that, once the row's
transaction has committed, asks the drainer to run. Every repository queues its sync
entries with `db.syncQueue.add` inside its own transaction, so one hook covers every
mutation without touching a repository or service.

- Drains only after the transaction **commits**; a rolled-back mutation never triggers one.
- One transaction that queues several entries (a stock event queues two) requests one drain.
- Skipped while the browser reports offline; the entry stays queued and the existing
  `online` trigger drains it.
- Drains never overlap. It closes one gap in the drainer's single-flight guard: an
  entry committed in the last instant of a running drain is followed by one more pass,
  bounded to 5 passes.
- A drain stopped by a failure is **not** retried in a loop; the next mutation,
  reconnect or startup retries.
- Unchanged: the drain loop, FIFO order, retries, failure classification, idempotency,
  authentication and the other triggers. Nothing is parallelized.

**Verified.** Unit tests plus an end-to-end test (real services and repositories over
fake-indexeddb, real drainer and executor, only `fetch` faked) for: online mutation
drains by itself; several mutations drain in order; an offline mutation drains on
reconnect; a closed tab's entry survives and startup drains it once; a transient or
network failure leaves the entry recoverable; a permanent rejection is kept as failed.
Frontend: 103 files, 2592 tests pass (owner-reported).

**Not verified.** The behavior on the live deployment; a real offline session on a
device. A drain whose request is rejected is not caught (`void run()`), the same as the
`online` trigger.

**Housekeeping.** The stale "Phase 6D-4 is deferred" comment in `main.jsx` was
corrected: login-triggered sync is implemented in `LoginPage`.

### Issue #45b — login and refresh no longer share one rate-limit budget

**Problem.** `POST /login` and `POST /refresh` shared one limiter, 10 requests per 15
minutes per IP, counting every request. The app refreshes its session on every full page
load, so about ten reloads locked the owner out of signing in.

**Fix.** `backend/src/middleware/authRateLimiter.js` now exports two limiters with
separate counters, each wired to its own route in `authRoutes.js`:

- `loginRateLimiter`: 10 per 15 minutes per IP, counting **failed** attempts only
  (`skipSuccessfulRequests` with `requestWasSuccessful`: failed means a response status of
  400 to 499; a 5xx, such as a database outage, does not use up the user's budget).
  Brute-force protection is kept; a successful sign-in is not an attempt worth limiting. Successes
  between failures do not reset the count.
- `refreshRateLimiter`: 60 per 15 minutes per IP, counting every request. Refresh tokens
  are long random secrets, so the limit only bounds abuse.

The error body (`RATE_LIMITED`, 429) and message are unchanged, so the frontend needs no
change. `AUTH_RATE_LIMIT_MAX_REQUESTS` is replaced by `LOGIN_RATE_LIMIT_MAX_FAILED_ATTEMPTS`
and `REFRESH_RATE_LIMIT_MAX_REQUESTS`; the three proxy test files that imported it were
updated.

**The numbers are initial operational limits, not researched values.** Review them against
real use.

**Verified.** The limiter and proxy test files pass, and the new tests fail when each old
behaviour is put back (one shared limiter; counting successes; both together). Not
changed and not verified: `TRUST_PROXY` on Vercel, and the limit being per instance on a
serverless host (G7 in `ROLLOUT_READINESS.md`).

### Sync drains are refused while signed out

**Found while reviewing #33A slice 1** (a fresh install queues 23 starting-list entries before
anyone has signed in). With no session, `performRefresh` returns quietly (no refresh token),
`apiClient.request` retries without credentials, and the 401 that comes back reaches the
classifier as an ordinary API rejection, which `syncFailureClassifier` treats as permanent
(pinned by its own test). Result, reproduced with the real stack and only `fetch` faked: a
drain with no session marked **all 23 entries `failed`**, and failed entries are never retried.
The same would have happened to any queued entry on an `online` event or a mutation made
while signed out.

**Fix.** `createSyncDrainer` takes an optional `isSignedIn`. When it returns false, `drain()`
returns `{ processed: 0, failed: 0, stopped: true, reason: 'signedOut' }` without touching the
queue or the network. `main.jsx` supplies `authManager.getStatus() === AUTHENTICATED`. Entries
stay `pending` and are delivered by the next drain made while signed in (startup after a
restored session, or the login screen's drain). The classifier's decision that a 401 reaching
it is permanent is unchanged, and `apiClient` is untouched. Omitting `isSignedIn` keeps the
old behaviour, so existing drainer tests are unchanged.

**Not covered:** a 401 that persists while the status is authenticated is still classified as
before; this only closes the signed-out case.

### #33A slice 1 — `settings` table and one-time default lists

**Schema.** Dexie `version(2)` adds `settings` (key/value, device-local, not synced). It is
separate from `session` on purpose: logout deletes only the session token row, so a
settings row survives logout. No existing table changes. `schema.test.js` opens a real
version(1) database (the fixture is the shipped version(1) exactly, and the test checks every
table's indexes against it), seeds rows, upgrades, and asserts every row survives.

**Seeding.** `classificationRepository.seedDefaults({ flagKey, records })` adds the starting
lists once. One Dexie transaction covers the four classification tables, `syncQueue` and
`settings`; the "already seeded" flag is read and written inside it, so the rows, their queue
entries and the flag commit together or not at all, and a second caller (another tab or
startup path) finds the flag set. Existing user data is preserved: a default whose name
already exists for its list or whose id is taken is skipped. **Name rule:** ignore case,
leading and trailing spaces, and extra spaces between words (the search's rule), so
"Personal  Care" matches "Personal Care" while "PersonalCare" does not; archived records count.
Once the flag is set nothing is re-created, so a deleted default stays deleted.

**Defaults.** `domain/classification/defaultClassifications.js`: the PRD lists plus Pulses and
Spices (categories); no default tags. Ids are fixed (`default-<list>-<slug>`) and permanent.
`services/defaultClassificationSeeder.js` supplies them; `main.jsx` runs it once at start, in
the background and not awaited. A failure leaves the flag unset so the next start retries.

**Signed-out startup.** The 23 entries are queued before anyone signs in. Because drains are
refused while signed out (see the entry above), they stay `pending`, nothing is sent, and the
login screen's drain delivers all 23 in order once the user signs in
(`seedStartupSync.integration.test.js`, real stack, only `fetch` faked). A control test shows
that without the gate the same drain marks all 23 failed.

**Verified.** Rollback tests at seven write boundaries, a real upgrade test, a same-connection
concurrency test, and negative controls (flag read outside the transaction; flag written after
it; the old name rule; a drifted version(1) fixture). **Limit:** the two-connection ("two
tabs") test also passes when the flag is read outside the transaction, because fake-indexeddb
does not interleave the two there; it proves no duplicates, not the isolation. Not verified: a
real browser, a real second tab.

### #33A slice 2 — product updates send only what changed

**Problem.** A queued product update carried a full snapshot (`{ ...product, fieldMutations }`),
and a stock commit queued `{ ...product, quantity }`. The backend applies every field present
in a payload, and only name, category, locations, tags, selling price and archived have a
per-field timestamp; unit, the low-stock settings, margin, notes, photo and purchase date are
applied as received, last arrival winning. So a device holding an older copy of a product
overwrote another device's change to any of those fields whenever it synced anything about
that product, including just adding stock.

**Fix.**
- `productRepository.update()` reads the row it is replacing inside its transaction and queues
  `id`, `fieldMutations` and only the fields whose value differs from that row (never
  `quantity`). The local row is still the whole product.
- `stockEventRepository` queues `{ id, quantity }` for the product entry of a stock or
  reversal commit (the sync layer strips `quantity`; the server derives it from the event).
- A create still sends the whole product, as the server needs it to insert.
- No backend change: the backend already leaves an absent field alone.

**Verified.** `backend/tests/twoDeviceProductSync.test.js` drives two devices end to end: the
real frontend services and repositories over separate IndexedDB databases, the real
`createSyncRequest`, the real backend app and a real MongoDB. Scenarios: A changes category,
stale B changes notes; A changes unit, stale B changes notes (both arrival orders);
simultaneous changes to different untracked fields; a stale device adding stock; and the same
field changed on both (later arrival wins, the unchanged contract). **Against the old code four
of the six fail** (unit, the reverse order, simultaneous changes, stock add); the category
case passes with the old code too, because category has a per-field timestamp. Payload-shape
tests are in `productRepository.sparseSync.test.js`.

**Existing test changed.** `syncEndToEnd.test.js` pinned the old behaviour: it asserted that a stock
commit queues a stale full snapshot. It is now two tests: the backend still ignores a stale
snapshot's tracked fields (defense in depth, with the old-shape entry queued by hand), and a
stock commit now queues only `{ id, quantity }` and leaves a newer server price alone.

**Quantity race (review finding).** `update()` compared the caller's quantity with a read taken
before its transaction, so a stock event committed in another tab in between could be overwritten
by the caller's older copy. Inside the transaction `update()` now stores the quantity that is
there at that moment (the caller's object is stored and returned unchanged in the normal case).
The regression test commits a stock event between the two reads; with the old write it fails.

**A rejected product create (review finding).** Reproduced with the real stack: when the server
permanently rejects a product's create and stock is added afterwards, the old code's full-snapshot
product entry happened to insert the product, but the stock event, sent first, was rejected as
"not found" and permanently failed; with sparse payloads nothing would have reached the server.
In both cases the event was lost for good, because a failed entry can never be re-queued.
Fix: `claimNextPending` skips entries that depend on a product whose **create** has failed
(a product update, stock event or change event for it). They stay `pending`, intact and in order,
and are not counted as failed. Only a failed create holds: a failed update or stock event does not,
so those products keep syncing as before. A create is recognised ONLY by the explicit
`isCreate: true` that `productRepository.create()` puts on its queue entry, never by payload
shape: before the sparse-payload change a product update was also a full snapshot with `createdAt`,
so shape cannot tell them apart. Entries queued before the marker existed have none and are never
held, even if one was really a create (conservative: they keep their old behaviour). `syncEndToEnd.test.js` runs the whole
case against the real backend: create rejected, stock and an edit added, nothing lost or failed
but the create, then (simulating what a retry will do) the create is put back to pending and
everything delivers in order. **Still open (#47):** nothing in the app can retry a failed entry
yet, so until then the held entries wait; they are visible as pending and nothing is lost.

**Notes.** The two-device test imports the frontend source from `../../frontend`, so it needs the
frontend dependencies installed (CI installs both) and skips itself with a message when they
are not. The #41 integration test's fake server now merges bodies as the real backend does.
Not changed: the same field edited on two devices is still last arrival wins; resolving that
needs inbound sync (#39). `update()` still replaces the whole local row, so a metadata edit made
from an older copy can undo another tab's change to a different field locally; only quantity is
protected.

### Sync drains take turns across tabs

**Found in review of #33A slice 2.** `syncDrainer`'s single-flight guard is a variable inside one
tab. Two tabs (or a tab and the installed app) on the same IndexedDB could drain the queue at the
same time. Claims are atomic, so no entry is claimed twice, but the order is not guaranteed: while
tab A is sending a product's create, tab B can send that product's stock event, which the server
rejects as "not found", and a permanent rejection is never retried. A reversal sent before the
event it reverses fails the same way. Worse, every drain starts by resetting all `processing`
entries to `pending`, including one another tab is sending at that moment, so B can send A's
in-flight entry again. This predates the sparse-payload work. Reproduced: with two tabs and no
coordination, B sent both the create and the stock event while A's send was still outstanding.

**Fix.** `data/sync/drainLock.js` wraps a drain in the Web Locks API (`shopstock-sync-drain`):
one holder at a time, queued first-come first-served, released automatically when the holder's
page closes or crashes. `createSyncDrainer` takes an optional `runExclusive` and runs every drain
inside it; `main.jsx` supplies the Web Locks wrapper. A second tab's drain waits, then finds
whatever is left (usually nothing). An entry abandoned by a closed tab is reset and re-sent by
the next holder, with nobody else sending meanwhile. The signed-in check is repeated once it is
the drain's turn. Where `navigator.locks` is missing, `createWebLocksRunExclusive()` returns
`undefined` and the drainer behaves exactly as before. The per-tab single-flight guard stays.

**Verified.** `syncDrainer.twoTabs.integration.test.js` uses two real Dexie connections to one
database, each with its own lifecycle and drainer, a stand-in executor that records send order,
and a fake lock manager with the Web Locks semantics (one holder, FIFO, released when the holder
goes away). With the lock, the second tab sends nothing while the create is in flight and the
order is create then stock event; after the holder's page closes, the other tab delivers both in
order. With the lock disabled both tests fail. **Not verified:** the real Web Locks API in a
real browser, or two real tabs. That the fake matches the browser's behaviour is an assumption
taken from the specification.

### #33A slice 3 — create a product together with its opening stock

**What.** `stockEventService.createProductWithOpeningStock({ fields, openingStock })`, backed by
`stockEventRepository.createWithOpeningStock`. Product and ADD event are validated together (any
error means nothing is written), then one Dexie transaction writes the product row (quantity =
the opening quantity), the product's create queue entry, the event row (with `appliedQuantity`)
and the event's queue entry, in that order, so the queue sends the product before its stock
event. Without `openingStock` it is an ordinary create. No comment is invented (stored `null`);
a missing cost stays unknown. A product never takes its quantity from `fields`: both this method
and `productService.createProduct` throw a `TypeError` for a `quantity` key (same style as
`updateProduct`'s locked fields), and the repository refuses a new product that already has stock. The repository also derives the
expected applied and resulting quantities itself with `applyStockEvent(0, event)` and rejects any
other values, including ones that agree with each other but not with the event (5 and 5 for a
24-unit event), so a product and its history can never contradict each other.

**One definition of "a create".** `productRepository.buildProductCreateSyncEntry` builds the
marked (`isCreate: true`) create entry and is used by both `create()` and the opening-stock
path, so a rejected create holds the opening stock event too (see the failed-create hold above).

**Verified.** Repository tests: the stored rows, the exact queue order and entries, decimal
quantities, rollback when each of the four writes fails (and a later attempt succeeds), and each
refusal. Service tests: real repositories, valid and invalid input, nothing written on error,
the quantity guard. Real-backend tests (`syncEndToEnd.test.js`): the product and event sync in one
drain, the server quantity matches, later stock stays consistent; and a rejected create holds the
opening stock event and delivers both after a retry. Controls: queueing the event first fails the
order tests and the end-to-end test; dropping the marker fails the marker and hold tests.

**Not done here.** No screen uses it yet (the product form is the next slice).

### #33A slice 4a — the product form's rules and logic (no screen yet)

**Domain rules.** `validateProduct` now checks `sellingPrice` (a finite number, not negative; null
and 0 allowed) and caps `marginOverride` below 100 (a margin of 100% or more has no finite price to
suggest). **A negative margin stays allowed:** an existing domain test deliberately pins that a
loss-leader is a legitimate choice, so the "0 to under 100" range assumed in the plan was NOT applied;
only the upper bound is new. The user-facing wording lives in one exported `PRODUCT_MESSAGES`, shared by
the domain and the form model so the same problem is never worded two ways.

**Cost coverage.** `classifyCostCoverage(projection)` returns `'complete'`, `'partial'` or `'none'`, and
`stockEventService.getCostSummary(productId)` returns the cost projection plus that state. The average
is over units WITH a recorded cost; it describes the whole stock only when coverage is `'complete'`.

**Form model** (`domain/product/productFormModel.js`, pure). Parsing typed numbers (no thousands
separators, no exponents); `formValuesFromProduct`; `validateFormValues` (per-field messages for create
and edit, a cost with no quantity is an error rather than silently dropped); `buildCreateInput`
(never a quantity in the fields, an unknown cost stays null); `buildEditPatch` (CHANGED FIELDS ONLY;
lists compared by content, cleared values sent as null, stored ids that are in no list are kept);
`computePricingView` (cost coverage, units without a cost, the latest cost offered only as an
ESTIMATE for them, current margin from the recorded-cost average, a suggested price rounded to
paise and always from the recorded-cost average, never from the estimate);
`costSummaryFromOpeningStock` (the same lines on the create form before anything is saved).
The suggested price uses the exact average (51.6667 / 0.8 = 64.58), not the rounded 51.67 shown on
screen (which would give 64.59); the mockup's 64.59 was computed from the rounded figure.

**Edits apply to the latest stored product.** `productService.applyProductEdit(productId, patch)`
reads the product as stored now and applies the patch to it. A form is opened at one moment and
saved at another; applying the patch to the screen's older copy failed outright when stock had moved
in the meantime (found by a test: `update()` rightly refuses a stale quantity) and would otherwise
write the old values of untouched fields back over newer ones. Change events record the real previous
values, an empty patch writes nothing, and with the sparse sync payload only the changed fields are
sent. **It is atomic.** Reading the latest product, applying the patch, building the change events and
writing all happen inside one transaction (`productRepository.updateLatest(id, compute)`, whose
`compute` runs synchronously inside it and shares its write path with `update()`), so two edits made at
the same moment, from two tabs or two quick saves, are applied one after the other and both survive;
an edit that reads first and writes later would let the second overwrite the first with a stale copy.
The change events of two edits to one field chain (the second starts from where the first ended).

**Hardening from review.** `parseNumberInput` rejects any value that converts to a non-finite number (a
400-digit string matched the pattern and became Infinity); the pricing helpers refuse an infinite
quantity, cost or price. `classifyCostCoverage` returns `'none'` for counts that are not finite
numbers, are negative or zero, or contradict each other (more units with a cost than units in total),
and compares the two counts at a FIXED precision of a millionth of a unit, so floating-point noise
between two sums of the same decimals (`0.1 + 0.2` vs `0.3`) is not a missing cost. The allowance is
fixed on purpose: a tolerance that grows with the total (1e-9 x total) would have hidden half a unit
at a billion units. `computePricingView` validates its cost summary before using any field of it
(recognised coverage; finite non-negative counts that do not contradict each other; a finite
non-negative average and latest cost when a cost is claimed; stated coverage equal to what the counts
say, for 'none' as well as the other two: both counts must be present, and a 'none' summary must have no
costed unit, so 'none' with five units costed, or with a count missing, is rejected) and treats a malformed or self-contradictory one as no cost information at all: no average, no
estimate, no margin, no suggestion.
Lists of ids are compared as SETS (`['a','a']` and `['a','b']` have the same length and every member of
one is in the other, yet differ) and a repeated id is never sent; a stored list that already holds a
repeat and is shown once in the form is not treated as a change.

**Verified.** Model unit tests (parsing, every validation rule, every field's patch, pricing states),
drift guards that keep the form's messages identical to the domain's and the stock factory's,
service tests for `getCostSummary`, and integration tests through the real services and
repositories: a notes-only edit queues exactly `id, notes, updatedAt, fieldMutations` and nothing on
the wire that could overwrite another field; opening and saving unchanged writes and queues nothing;
another tab's change survives. With `buildEditPatch` returning a full object, 19 of these tests fail.
Concurrency tests: three quick saves of different fields, two tabs saving at the same moment, a
competing save started by Dexie's reading hook in the middle of an edit, chained change events for one
field, and a failing edit beside a good one; the repository's `updateLatest` has rollback tests at all
six write boundaries. With the old read-then-write implementation the four concurrency tests fail.

### #33A slice 4b — the product form screen

**What it is.** `ProductFormPage` is rebuilt around the 4a model: Name (required) and Notes, then
"Where it fits" (category and unit selects, location and tag chips), then three collapsed optional
sections: Opening stock (create only), Pricing, Low-stock alert. One column on a phone, two from 48rem,
no fixed action bar, 44px targets, existing tokens. The page is an adapter: meaning, validation, the
create input, the changed-fields patch and the pricing lines live in `productFormModel.js`.
New pieces: `components/product-form/` (`TextField`, `FormSection`, `ClassificationFields`,
`OpeningStockFields`, `PricingFields`, `LowStockFields`), `domain/shared/money.js` (rupee formatting).

**What it calls.** Create: `stockEventService.createProductWithOpeningStock({ fields, openingStock })`
(never a quantity in `fields`). Edit: `productService.applyProductEdit(product.id, patch)`, where
`patch` is ONLY the fields the user changed, applied to the product as stored at that moment (atomic,
see 4a); an empty patch writes nothing and goes to the detail page. Lists come from
`classificationService.list(type, { includeArchived: true })`; edit also asks
`stockEventService.getCostSummary(productId)` for the cost lines.

**Decisions followed.** The create line is "Add a product to your stock." Locations and tags are chips
plus a "+ Add" checkbox list of the remaining active records; creating a record is not done here. A
stored archived choice stays visible labelled "(archived)", and an id with no record shows as "Removed
<thing>", so nothing stored is dropped silently; archived records are never offered for new
selections. Problems show twice: a summary notice at the top (kept) and a message at each field tied
with `aria-invalid` and `aria-describedby`; a section with a problem opens itself and cannot be collapsed
until the problem is fixed (the summary click is stopped and a stray toggle is put back, because React
does not re-apply an unchanged `open` prop after the browser toggles it), and the summary is DERIVED
from the fields' own problems plus any the service reported, so correcting a field removes its message
from both places at once. The low-stock switch
is independent of the number (both are saved as entered). Section headers carry words
("Not set", "Added", "Off"), never an amount. Pricing wording keeps the 4a rules: an average is "the
recorded-cost average" unless every unit has a cost, the latest cost for the rest is "only an estimate",
no cost says so and offers no suggestion, and "Use ₹X" is the only thing that changes the selling price.

**Existing tests changed, and why** (all in `ProductFormPage.test.jsx` unless noted). The harness now
supplies one double as the three services; `createProduct` became `createProductWithOpeningStock`
(called with `{ fields, openingStock }`) and `updateProduct` became `applyProductEdit` (called with the
product id, not the loaded object). The tests whose behaviour genuinely changed, because the form now
checks the entered values before calling any service: "shows the domain validation message, linked to
the name input, and stays on the form" (create) and its edit twin; "whitespace-only name is sent
trimmed..."; "clears a previous validation error when resubmitting"; "announces validation errors with a
div alert...". They now assert the message at the top and at the Name field, and that no service is
called. "never sends quantity or other fields, and passes the loaded snapshot" now asserts the id.
Added: "a problem the service reports is shown in the summary...". In `ProductFormPage.r7a.test.jsx`:
the harness, "several errors are several list items" (now types a name so the service reports them),
the Name field's `aria-describedby` (help text and its own message), and "shows only the fields the
product has today" (now lists the form's fields and asserts no photo, expiry or barcode control).
Everything else in both files passes unchanged.

**Verified.** 49 new page tests (`ProductFormPage.fields.test.jsx`), money tests, 12 CSS layout tests.
Controls: sending the whole form instead of the changed fields fails 20 page tests; offering archived
records fails 2; a literal pixel size fails the token test. **Not verified:** a real browser (layout,
focus rings, contrast, enlarged text, soft keyboard), screen readers, long names on a real narrow screen.

### #33A slice 4c — the product page says where the product fits

**What it shows.** Under the title: the category as a labelled line, and locations and tags as
named lists of read-only chips (only the groups the product has; no empty block). Beside the quantity:
the product's unit, as the shop named it and never pluralised (units are the shop's own words, so
"24 Packet", "12.5 Kg"). After the stock actions and before the history: the product's notes under a
"Notes" heading, as plain text exactly as written, with line breaks and any leading or trailing whitespace kept (never as markup; only the decision whether to show the section looks at the trimmed text), and no section at all
for empty or whitespace-only notes. The quantity row's old comment saying the page does not resolve the
unit is gone, because it now does.

**Where the names come from.** `services/classificationLists.js` loads the four lists (archived records
included) and is now shared with the product form, which no longer has its own copy.
`domain/classification/productClassificationView.js` (pure) turns the product's ids into names:
an archived record is named and marked "(archived)" because the product still holds it; an id with
no record, or a record with no usable name, is LEFT OUT and no raw id is ever shown as a name (the edit
form, where it can be removed, says "Removed <thing>" instead); repeated ids show once; missing or
malformed lists mean nothing to show, never an error.

**Reading names never costs the page anything.** While the lists load there is no loading text; if they
cannot be loaded (or no classification service is provided) the page shows no names, no alert, and
everything else exactly as before. The existing detail tests, which provide no classification service,
pass unchanged.

**Verified.** 26 page tests (`ProductDetailPage.classification.test.jsx`), 14 for the helper and the
loader, 8 CSS tests (read-only chips: wrap long names, tokens only, no pointer cursor, no positioning,
so nothing touches the fixed action bar). Controls: dropping the archived marker fails 3 tests; showing
a raw id for a missing record fails 4. **Not verified:** a real browser (how it looks and wraps),
screen readers, long names on a narrow screen.

### #39 slice 2 — default seeding never overwrites

Seed uploads carry `seed: true`; the server inserts them only if absent and returns the stored
record. Dexie `version(3)` flags seed entries already queued, under four conditions (see
`flagLegacySeedEntries.js`, including its one known residual). Names already overwritten on
the server are not recoverable, and a browser on the old cached app can overwrite until it
updates. Not verified: Atlas, a real browser upgrade, or rolling back to the older client
after the database is at version 3.

### CI — two clock-dependent tests

CI run 10 (`8d3ae88`) failed in `productFormModel.integration.test.js`: two writes in one
millisecond left `updatedAt` out of the sparse patch. Runs 5 and 8 failed in
`stockEventService.test.js` `getHistory`: equal `recordedAt` values have no defined order (#47).
Both tests now set the clock between writes. Assertions and production code are unchanged.
Verification is recorded on the CI run for the commit; a local pass is not a CI pass.

Follow-up, same cause: five tests that had not yet failed in CI (three in the form integration
test, one repository ordering test, one latest-cost test) now set the clock between writes.
Found by running the suite with `Date` frozen. Assertions are unchanged.

### #39 slice 1 — stock events follow server commit order

A stale `expectedCurrentQuantity` no longer rejects an event by itself (ARCHITECTURE.md,
"Amendment (#39)"). Reversal checks now run before the quantity rule. A unique partial index
on `(ownerId, reversalOf)` was added. Two backend tests that encoded the old rule were changed
on purpose. No frontend code changed. Not verified: Atlas, including building the new index
on existing data.

### #39 slice 3 — per-owner change log (server only)

Every write to a synced collection (products, stock events, change events, four classification
lists) now runs through `runLoggedWrite`: one transaction takes the owner's next revision,
does the writes and appends one `changes` entry holding the full post-write documents (at most
three). `GET /api/changes?since&until&limit` serves it in pages of at most 500 entries or about
1 MB, never splitting an entry. `npm run backfill:changes` logs documents that predate it.

- Duplicates, existing-id seeds, rejected requests and upserts unchanged apart from `updatedAt`
  abort the transaction: no revision is used, and the stored `updatedAt` is no longer bumped.
- A write gives up after 5 attempts or 10 s with 500 `INTERNAL_ERROR`. A commit whose outcome is
  unknown is retried as a commit; if it never resolves the write may have happened, never partly.
- Writers are now serialised per owner, so the tests that forced a stale pre-read between a
  read and a write were replaced by real concurrent requests (`productLwwConcurrency.test.js`),
  and one stub in `productChangeEventRoutes.test.js` was adapted.
- Largest entry the API allows: 0.83 MB (measured), against Vercel's 4.5 MB response limit.
- Local numbers through the real write path (one node, not Atlas): 5 simultaneous writers p95
  110 ms; 10 writers fail 2% (clean 500s, data consistent); 20 writers 18%.
- The backfill checks "already logged?" once outside the transaction (entries are never deleted,
  so a positive answer is final) and again inside it. A document it gives up on after its bounded
  retries is reported (`onFailure`), left unlogged, and completed by the next run.
- The write's 10 s deadline now starts after the models are initialised (it used to start before,
  so a slow cold start could use it up). `runLoggedWrite` takes `sleep` and `now` options for
  tests only; `tests/loggedWrite.test.js` covers the retry rules with them. The two backfill/live
  write race tests are event-driven (`tests/helpers/orderedRace.js`).
- `npm run verify:changes` is a read-only check of the log for one or all owners: no gaps, the counter
  equals the last revision, every document has an entry and its newest entry equals its current
  state (a mismatch is re-read once, since a live write can land in between). `-- --preflight` also
  checks the required indexes and that no event has two reversals. It disables automatic index
  creation so it cannot change the database it checks. Run it after the backfill, on production too.
- **Atlas gate passed on 2026-12-18** using a disposable database and a Vercel Preview. The
  run used 100 writes per level and 15 stress documents. All checks passed. At 1/2/5/10
  writers the failure rates were 0%/0%/60%/79%, with consistency maintained at every level.
  Atlas ping p50 was 185 ms in Vercel iad1. Retry exhaustion returned 500 in 2.17 s with
  state unchanged. Both ordered races passed. Stress produced no stale entries or gaps,
  and the rerun cleared all three remaining unlogged documents.
- The gate-only preflight and verification passed. Backfill skipped 23 already-logged
  documents in 2.83 s and appended none on rerun. No production dataset was copied;
  realistic-data backfill throughput remains unmeasured. Nothing reads the log yet.

### #39 P1 — change-log epoch, `409` for a cursor beyond the log (server only)

Prerequisite for slice 4 (client merge), from the slice 4 plan review. Server only; no client file
changed and nothing reads the log yet.

- **`409 CONFLICT` for a cursor beyond the log.** `GET /api/changes` now checks, in this order:
  parameter syntax and ranges (`400`); `since > until` (`400`); `since` or `until` beyond the current
  revision (`409`). A request that is both malformed and beyond the log is therefore a `400`. The
  client may answer a `409`, and only a `409`, with a full re-pull. No new error code was added.
- **Log epoch.** The owner's counter carries an `epoch`, a random id naming one generation of the
  log, returned on every page as `epoch`. It is set in the same atomic update that takes a revision,
  only while it is missing (a new counter, or a slice 3 counter on its next write), so it never
  changes by itself and racing first writes agree on one. `epoch` is `null` only when no revision has
  ever been committed (head 0). A counter that exists without an epoch is answered `500` rather than
  guessed at.
- **Client rules for `null` (to be implemented in slice 4).** A device with no established epoch and
  cursor 0 that is served `null` is at an empty server: nothing to apply, and it stays at cursor 0
  with no epoch. A first non-null epoch is adopted only from cursor 0, while applying from revision 1.
  A device holding an established epoch and cursor above 0 that is served `null`, a different epoch,
  or a `409` is in recovery. It never treats a later epoch as a continuation of an earlier one.
- **Backfill and verifier.** The `backfill:changes` command first stamps every counter with no epoch
  (takes no revision; safe beside live writers). Only the command does: `backfillChanges()` called
  directly leaves counters as they are, so its result shape is unchanged. `verify:changes` fails a counter with no epoch and prints
  each owner's epoch.
- **`rotate:changes-epoch`.** An explicit, compare-and-set script for the one case that needs it, a
  restore from backup. It needs `--confirm-database` to equal the database actually connected to,
  `--owner`, and `--expect-epoch` (a second run with the same arguments is rejected); supports
  `--dry-run`; changes one field only; never prints the connection string. Nothing in the application
  imports it. See `docs/CHANGE_EPOCH_RUNBOOK.md`.
- **Known limit.** An epoch detects a log that was recreated. A restore brings the old epoch back,
  which is why rotation after a restore is mandatory and is a runbook step, not automatic.
- **Contract wording corrected.** Field LWW is timestamp-only: the incoming change wins when no
  timestamp is stored or `incoming >= stored` (milliseconds). `eventId` records which event holds the
  win; it never breaks a tie. A tie goes to the later arrival.
- **Tests.** Backend 541 to 574. New: ordering of the three checks, 409 cases and the cursor at
  exactly head, epoch on every page and stable across writes, racing first writes, a rejected first
  write leaving no counter, an unstamped counter (500, then stamped by a write), a replaced log seen
  through the epoch and through 409, `stampMissingEpochs`, the verifier's epoch check, and the
  rotation script (library and command line). Each new guard was mutated once to confirm its test
  fails. Frontend untouched.
### #39 P2a — per-owner database, workspace, owner-guarded sync (client)

Prerequisite for slice 4 (client merge), from the slice 4 plan review. Client only.
Design: `docs/ARCHITECTURE.md`, "Account isolation".

- **`shopstock-owner-<ownerId>`** per account (`data/db/ownerSchema.js`, its own `version(1)`:
  the domain tables, `syncQueue` and `settings`, no `session`). The device database keeps the
  session and the untouched pre-P2 tables.
- **Owner identity** (`auth/ownerIdentity.js`): the token's `sub`, validated (`^[A-Za-z0-9_-]{1,64}$`)
  before it can name a database. Stored in the `session` row with the refresh token, so it cannot
  outlive it. `authManager.getOwnerId()` added.
- **Workspace** (`workspace/createWorkspace.js`) replaces the one-time wiring in `main.jsx`;
  **`workspaceManager`** keeps exactly one open and swaps on account change; **`WorkspaceGate`**
  opens it inside `AuthGate` and remounts the screens per owner.
- **Owner guard in the drainer**, re-checked before every claim; **per-owner drain lock**.
- **Offline start** opens the stored owner's data without signing anyone in. A session stored by an
  older version has no owner: the gate says to connect once, and the data stays safe on the device.
- **Existing tests changed (2 assertions, `authManager.test.js`):** `setRefreshToken` is now called
  with `('refresh-1', null)` (the owner read from the token rides along), and the method list gains
  `getOwnerId`. `vite.config.js` adds `src/workspace/**` to the jsdom tests. No other existing test
  changed. `syncTriggers.triggerStartupSync` is no longer used by the app (kept, with its tests).
- **Tests.** Frontend 3097 to 3177 (134 files). New: identity parsing, session-row owner lifecycle,
  authManager owner handling with the real session store, schema parity with the device database and
  isolation, per-owner lock, the per-claim guard, the manager's state machine (including burst changes
  and a failing close), the workspace on real databases (owner and non-owner sessions, offline,
  sign-in drain, close mid-request), `WorkspaceGate`, and A to sign out to B to sign out to A with
  pending and failed entries and an offline start. Each new guard was mutated once to confirm its
  test fails.
- **Review round 1 (PR #72), fixed:** (1) the manager re-reads the session after a workspace opens
  and never publishes an owner who is no longer the target, including when the open fails; (3) a
  workspace that cannot be closed is kept, reported `failed / closeFailed`, blocks any other owner
  opening, and is retried; `close()` is repeatable; the old owner's screens are withdrawn as closing
  starts. Smaller items: `sessionStore.js` and `useAuthSession.js` comments corrected; the
  `ownerIdentity.test.js` fixture that looked like a secret (a 24-hex id) replaced by a plain id.
  (2) **Missing Web Locks:** first answered by keeping the pre-P2 unlocked fallback; **reversed by the
  owner's decision, see the next entry.**
- **Not in P2a:** adoption of pre-P2 data (P2b) and the `X-Shop-Owner` server check (P2c). Do not
  release P2a without P2b: the pre-P2 data would be hidden.

### #39 P2a, PR #72 — sync fails closed without Web Locks (outbound and inbound)

Decision: both outbound and inbound sync fail closed when the Web Locks API is unavailable. Data
integrity over degraded cross-tab sync; the shop uses one device at a time, occasionally up to three.

- **Outbound.** The drainer needs a lock runner and runs a drain only while holding the lock
  (`syncDrainer.js`, `runLocked`). No runner, no Web Locks (`WebLocksUnavailableError`), or a rejected
  request returns `{ processed: 0, failed: 0, stopped: true, reason: 'lockUnavailable' | 'lockFailed' }`
  without claiming, recovering or sending anything (the stale-entry recovery runs inside the locked
  turn, so it is skipped too). `lockUnavailable` is warned once per drainer, actionably; `lockFailed`
  every time, with the error. Signed-out still wins and is silent. `allowUnlocked` is the explicit
  test-only escape; production never sets it.
- **One classifier for both directions.** `runWithLock` (`drainLock.js`) tells unavailable, failed and
  "the work threw" apart; the drainer uses it now and slice 4's pull must. **There is no inbound code in
  the repository yet** (slice 4 has not started), so "preserve inbound fail-closed" is the contract
  (G), not an existing behaviour; what exists and is tested is the shared primitive the pull will go
  through, with a stand-in pull that never starts without the lock.
- **Recovery.** `createRequiredWebLocksRunExclusive` asks the browser at every call, so a workspace
  that starts without locks and later has them drains again with no restart.
- **Lock release.** Web Locks release when the work settles; tested for success, for an unexpected
  throw (the drain rejects, the lock is free, the next drain runs) and for a rejected request.
- **Bug found by a test and fixed:** `createWebLocksRunExclusive(undefined)` falls to its default and
  silently substituted the real `navigator.locks` for a getter that said "none"; the getter's result is
  now normalised with `?? null`.
- **Existing tests changed.** (a) Every test drainer built without a lock now passes
  `allowUnlocked: true`, mechanically (27 constructions in `syncDrainer.test.js` and one each in six
  other files): same assertions. (b) `syncDrainer.test.js`, "a failing exclusive wrapper does not wedge
  the drainer": a rejected lock request used to reject the drain; it now resolves `lockFailed`, and the
  next call still runs. (c) The workspace tests that passed `locks: null` to mean "unlocked" now pass a
  fake lock manager (`tests/helpers/fakeLocks.js`); the test that asserted the old same-tab fallback is
  replaced by fail-closed tests. (d) `createWorkspace.crossTabLocking` is now a getter; the start-up
  warning added in review round 1 is removed (the drainer's warning replaces it).
- **Historical note.** The Phase 33A entry above ("Where navigator.locks is missing ... returns
  undefined and the drainer behaves exactly as before") describes the behaviour before this change and
  is left as written; it is superseded here.
- **Limitations.** No in-app indication yet: in an unsupported browser the pending-changes count keeps
  growing and the reason is only in the console. The real Web Locks API in real tabs is still unverified
  (a fake with the specified semantics is used). Two tabs of one account share a lock; two accounts do
  not.

## Phase 8 — Export + PWA polish + hardening — NOT STARTED

> Candidate items surfaced during 7I. **Not scoped and not committed to;** listed
> so they are not lost: real PWA icons and the manifest `theme-color` (N-02);
> verifying the service-worker update flow; an explicit decision on dark mode
> (a documented 7A non-goal); optional loading-state polish; recording Lighthouse
> scores; login ergonomics (autofill hints, show-password); and an earlier JSON
> export, since there is no backup path while pull is absent (risk 1).

---

## Assumptions in effect (see ARCHITECTURE.md for detail)

1. Average known cost = all-time recorded-cost additions.
2. Reversal events are themselves reversible.
3. Photos: IndexedDB blob locally, free-tier object storage on sync.

## CI — latest-cost tests

Two latest-cost tests depended on distinct `recordedAt` values without setting the clock. One
frozen-clock run had missed them, because equal timestamps resolve by random id; ten repeated
runs found them. Test-only; assertions unchanged.
