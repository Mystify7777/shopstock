// The product form's logic, with no screen in it (#33A).
//
// The form holds what the user typed as TEXT. This module turns that into things the
// rest of the app understands, and back: parsing numbers, validating each field with a
// message the user can act on, building the input for a create, building the PATCH for
// an edit (changed fields only), and working out the pricing lines (cost coverage,
// current margin, suggested price) without ever presenting a guess as a fact.
//
// Pure: no React, no database, no network.

import { PRODUCT_MESSAGES } from './productValidation.js';
import { isValidDateOnly, todayDateOnly } from '../shared/dates.js';
import {
  calculateActualMargin,
  calculateSuggestedSellingPrice
} from '../pricing/marginCalculations.js';
import { classifyCostCoverage } from '../pricing/costCalculations.js';

// Worded exactly as the stock-event factory words them; a test keeps the two in step.
export const OPENING_STOCK_MESSAGES = Object.freeze({
  quantity: 'Quantity must be greater than 0.',
  cost: 'Cost per unit must be a non-negative number, or left blank.',
  purchaseDate: 'Purchase date is not a valid date.',
  quantityMissing: 'Enter the opening quantity, or clear the cost.'
});

// ---------------------------------------------------------------------------
// Numbers typed into a box
// ---------------------------------------------------------------------------

// Digits with an optional decimal point and an optional leading minus. No thousands
// separators and no exponent: "1,5" is ambiguous and "1e3" is a typo, so neither is
// guessed at.
const NUMBER_PATTERN = /^-?(\d+\.?\d*|\.\d+)$/;

/**
 * @param {unknown} text

 * @returns {{ blank: boolean, valid: boolean, value: number|null }}
 *   blank: nothing was typed (valid, and means "no value").
 *   valid: false when something was typed that is not a finite number: letters, a
 *   separator, an exponent, or so many digits that it overflows to Infinity.
 */
export function parseNumberInput(text) {
  const trimmed = text == null ? '' : String(text).trim();
  if (trimmed === '') return { blank: true, valid: true, value: null };
  if (!NUMBER_PATTERN.test(trimmed)) return { blank: false, valid: false, value: null };
  const value = Number(trimmed);
  // A very long run of digits matches the pattern but converts to Infinity. That is not a
  // number anyone meant, and Infinity must never reach a price, a margin or a quantity.
  if (!Number.isFinite(value)) return { blank: false, valid: false, value: null };
  return { blank: false, valid: true, value };
}

const numberToText = (value) => (typeof value === 'number' && Number.isFinite(value) ? String(value) : '');

// ---------------------------------------------------------------------------
// Form values <-> product
// ---------------------------------------------------------------------------

/** A blank form for a new product. */
export function emptyFormValues(today = todayDateOnly()) {
  return {
    name: '',
    notes: '',
    categoryId: '',
    unitId: '',
    locationIds: [],
    tagIds: [],
    sellingPrice: '',
    marginOverride: '',
    lowStockThreshold: '',
    lowStockDisabled: false,
    openingQuantity: '',
    openingCost: '',
    openingPurchaseDate: today
  };
}

/** The form's values for an existing product. Opening stock does not apply to an edit. */
export function formValuesFromProduct(product) {
  return {
    ...emptyFormValues(''),
    name: product.name ?? '',
    notes: product.notes ?? '',
    categoryId: product.categoryId ?? '',
    unitId: product.unitId ?? '',
    locationIds: [...(product.locationIds ?? [])],
    tagIds: [...(product.tagIds ?? [])],
    sellingPrice: numberToText(product.sellingPrice),
    marginOverride: numberToText(product.marginOverride),
    lowStockThreshold: numberToText(product.lowStockThreshold),
    lowStockDisabled: product.lowStockDisabled === true
  };
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/**
 * Check every field and say what is wrong with each, in words the user can act on.
 *
 * @param {object} values  The form's values (text for numbers).
 * @param {{ mode: 'create'|'edit', hasPhoto?: boolean }} options
 *   hasPhoto: the product already has a photo, so an empty name is allowed.
 * @returns {{ errors: Record<string, string>, messages: string[] }}
 *   errors: field name -> message. messages: the same messages in field order, without
 *   repeats, for the summary at the top of the form.
 */
export function validateFormValues(values, { mode, hasPhoto = false } = {}) {
  const errors = {};

  if (typeof values.name !== 'string' || values.name.trim() === '') {
    if (!hasPhoto) errors.name = PRODUCT_MESSAGES.needsNameOrPhoto;
  }

  const price = parseNumberInput(values.sellingPrice);
  if (!price.valid) errors.sellingPrice = PRODUCT_MESSAGES.sellingPriceNumber;
  else if (price.value !== null && price.value < 0) errors.sellingPrice = PRODUCT_MESSAGES.sellingPriceNegative;

  const margin = parseNumberInput(values.marginOverride);
  if (!margin.valid) errors.marginOverride = PRODUCT_MESSAGES.marginNumber;
  else if (margin.value !== null && margin.value >= 100) errors.marginOverride = PRODUCT_MESSAGES.marginTooHigh;

  const threshold = parseNumberInput(values.lowStockThreshold);
  if (!threshold.valid) errors.lowStockThreshold = PRODUCT_MESSAGES.thresholdNumber;
  else if (threshold.value !== null && threshold.value < 0) errors.lowStockThreshold = PRODUCT_MESSAGES.thresholdNegative;

  if (mode === 'create') {
    const quantity = parseNumberInput(values.openingQuantity);
    const cost = parseNumberInput(values.openingCost);

    if (!quantity.blank) {
      if (!quantity.valid || !(quantity.value > 0)) errors.openingQuantity = OPENING_STOCK_MESSAGES.quantity;
      if (!cost.valid || (cost.value !== null && cost.value < 0)) errors.openingCost = OPENING_STOCK_MESSAGES.cost;
      if (!isValidDateOnly(values.openingPurchaseDate)) errors.openingPurchaseDate = OPENING_STOCK_MESSAGES.purchaseDate;
    } else if (!cost.blank) {
      // A cost with no quantity would be silently dropped; say so instead.
      errors.openingQuantity = OPENING_STOCK_MESSAGES.quantityMissing;
      if (!cost.valid || cost.value < 0) errors.openingCost = OPENING_STOCK_MESSAGES.cost;
    }
  }

  return { errors, messages: messagesInFieldOrder(errors) };
}

// The order the form shows its fields in, which is the order its problems are listed in.
const FIELD_ORDER = [
  'name', 'sellingPrice', 'marginOverride', 'lowStockThreshold',
  'openingQuantity', 'openingCost', 'openingPurchaseDate'
];

/**
 * The messages for a field-error map, each distinct message once, in the order the fields
 * appear on the form. The summary at the top of the form is built from this, so it always
 * says exactly what the fields still say.
 *
 * @param {Record<string, string>} errors  field name -> message
 * @returns {string[]}
 */
export function messagesInFieldOrder(errors) {
  const messages = [];
  for (const field of FIELD_ORDER) {
    if (errors[field] && !messages.includes(errors[field])) messages.push(errors[field]);
  }
  return messages;
}

// ---------------------------------------------------------------------------
// Building what gets saved
// ---------------------------------------------------------------------------

const orNull = (text) => (text === '' || text == null ? null : text);
const numberOrNull = (text) => parseNumberInput(text).value;

/**
 * The input for creating a product (and its opening stock, if a quantity was typed).
 * The values must already have passed validateFormValues.
 *
 * @returns {{ fields: object, openingStock: object|null }}  For
 *   stockEventService.createProductWithOpeningStock. `fields` never has a quantity.
 */
export function buildCreateInput(values) {
  const fields = {
    name: values.name.trim(),
    notes: values.notes,
    categoryId: orNull(values.categoryId),
    unitId: orNull(values.unitId),
    locationIds: unique(values.locationIds),
    tagIds: unique(values.tagIds),
    sellingPrice: numberOrNull(values.sellingPrice),
    marginOverride: numberOrNull(values.marginOverride),
    lowStockThreshold: numberOrNull(values.lowStockThreshold),
    lowStockDisabled: values.lowStockDisabled === true
  };

  const quantity = parseNumberInput(values.openingQuantity);
  const openingStock = quantity.blank
    ? null
    : {
        quantity: quantity.value,
        costPerUnit: numberOrNull(values.openingCost),
        purchaseDate: values.openingPurchaseDate
      };

  return { fields, openingStock };
}

// Lists of ids hold each id at most once, so they are compared as SETS. Comparing lengths
// and membership one way round is not enough: ['a', 'a'] and ['a', 'b'] have the same
// length and every member of the first is in the second, yet they differ.
const unique = (list) => [...new Set(list)];
const sameMembers = (a, b) => {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((item) => right.has(item));
};

/**
 * The PATCH for an edit: ONLY the fields whose value the user actually changed.
 * An empty patch means nothing changed. This is what keeps an edit from becoming a
 * full-object update: a field the user did not touch is never in the patch, so it is
 * never sent to the server, and a device holding an older copy cannot overwrite
 * another device's change to it. Lists are compared as sets of ids (checking and
 * unchecking the same box leaves the list as it was); a cleared value is sent as null.
 *
 * The values must already have passed validateFormValues.
 *
 * @param {object} product  The product as it was when the form opened.
 * @param {object} values   The form's values.
 * @returns {object}
 */
export function buildEditPatch(product, values) {
  const patch = {};

  const name = values.name.trim();
  if (name !== (typeof product.name === 'string' ? product.name.trim() : '')) patch.name = name;

  if (values.notes !== (typeof product.notes === 'string' ? product.notes : '')) patch.notes = values.notes;

  if (orNull(values.categoryId) !== (product.categoryId ?? null)) patch.categoryId = orNull(values.categoryId);
  if (orNull(values.unitId) !== (product.unitId ?? null)) patch.unitId = orNull(values.unitId);

  if (!sameMembers(values.locationIds, product.locationIds ?? [])) patch.locationIds = unique(values.locationIds);
  if (!sameMembers(values.tagIds, product.tagIds ?? [])) patch.tagIds = unique(values.tagIds);

  for (const field of ['sellingPrice', 'marginOverride', 'lowStockThreshold']) {
    const next = numberOrNull(values[field]);
    if (next !== (product[field] ?? null)) patch[field] = next;
  }

  if ((values.lowStockDisabled === true) !== (product.lowStockDisabled === true)) {
    patch.lowStockDisabled = values.lowStockDisabled === true;
  }

  return patch;
}

// ---------------------------------------------------------------------------
// Pricing lines
// ---------------------------------------------------------------------------

const round2 = (value) => Math.round((value + Number.EPSILON) * 100) / 100;

const isNonNegativeFinite = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/**
 * A cost summary the pricing lines may rely on, or null.
 *
 * The summary comes from stock history (or from the form's own opening stock), but it is
 * only used to say things about money, so it is checked rather than trusted: a recognised
 * coverage state, finite non-negative counts that do not contradict each other, and, when
 * some cost is claimed to be known, a finite non-negative average and latest cost. The
 * stated coverage must also be what the counts say it is ('complete' with fewer units
 * costed than units added is a contradiction, not a summary). Anything else yields no
 * average, no estimate, no margin and no suggestion.
 *
 * A 'none' summary carries no cost, so only its unit count is kept.
 *
 * Exported so the validation itself can be tested directly: through computePricingView an
 * accepted 'none' with no units looks the same as a rejected summary.
 *
 * @returns {object|null} The normalised summary, or null when it cannot be relied on.
 */
export function usableCostSummary(summary) {
  if (!summary || typeof summary !== 'object') return null;
  const { coverage } = summary;
  if (coverage !== 'complete' && coverage !== 'partial' && coverage !== 'none') return null;

  // Both counts must be PRESENT and valid, for every state including 'none'. A missing
  // count is not a zero.
  const known = summary.knownCostQuantity;
  const total = summary.totalQuantity;
  if (!isNonNegativeFinite(known) || !isNonNegativeFinite(total)) return null;

  // The stated coverage must be what the counts say, for all three states. 'none' is no
  // exception: a summary that says 'none' while some units have a recorded cost is
  // contradictory, not a summary with zero known units.
  if (classifyCostCoverage({ knownCostQuantity: known, totalQuantity: total }) !== coverage) return null;

  if (coverage === 'none') {
    // The classifier also answers 'none' for counts that contradict each other (more units
    // costed than units in total), so 'none' must additionally have NO costed unit.
    if (known !== 0) return null;
    return { coverage: 'none', averageKnownCost: null, latestCost: null, knownCostQuantity: 0, totalQuantity: total };
  }

  if (!isNonNegativeFinite(summary.averageKnownCost) || !isNonNegativeFinite(summary.latestCost)) return null;

  return {
    coverage,
    averageKnownCost: summary.averageKnownCost,
    latestCost: summary.latestCost,
    knownCostQuantity: known,
    totalQuantity: total
  };
}

/**
 * What the form may say about cost, current margin and a suggested price.
 *
 * The average is the average over units WITH a recorded cost; it is not the average
 * cost of the whole stock unless coverage is 'complete'. For the units without a cost
 * the latest cost is offered as an ESTIMATE (never a recorded fact), and a suggested
 * price always rests on the recorded-cost average, never on that estimate.
 *
 * The cost summary is validated first (see usableCostSummary); a malformed or
 * self-contradictory one is treated as no cost information at all.
 *
 * @param {object} input
 * @param {number|null} input.sellingPrice   The selling price in the form, as a number.
 * @param {number|null} input.marginOverride The target margin in the form, as a number.
 * @param {object|null} input.costSummary    From stockEventService.getCostSummary (or
 *   costSummaryFromOpeningStock); null means no cost information.
 */
export function computePricingView({ sellingPrice = null, marginOverride = null, costSummary = null } = {}) {
  const summary = usableCostSummary(costSummary) ?? {
    coverage: 'none', averageKnownCost: null, latestCost: null, knownCostQuantity: 0, totalQuantity: 0
  };
  const { coverage } = summary;
  const averageCostPerUnit = coverage === 'none' ? null : summary.averageKnownCost;
  const knownUnits = summary.knownCostQuantity;
  const totalUnits = summary.totalQuantity;

  let currentMargin = null;
  if (averageCostPerUnit !== null && typeof sellingPrice === 'number' && Number.isFinite(sellingPrice)) {
    currentMargin = calculateActualMargin(averageCostPerUnit, sellingPrice).marginPercent;
  }

  let suggestedPrice = null;
  if (averageCostPerUnit !== null && typeof marginOverride === 'number' && Number.isFinite(marginOverride) && marginOverride < 100) {
    const { suggestedPrice: raw } = calculateSuggestedSellingPrice(averageCostPerUnit, marginOverride);
    suggestedPrice = raw === null ? null : round2(raw);
  }

  return {
    coverage,
    averageCostPerUnit,
    latestCost: coverage === 'none' ? null : summary.latestCost,
    knownUnits,
    totalUnits,
    unitsWithoutCost: Math.max(0, totalUnits - knownUnits),
    estimateCostPerUnit: coverage === 'partial' ? summary.latestCost : null,
    currentMargin,
    suggestedPrice
  };
}

/**
 * The cost summary a NEW product will have once its opening stock is saved, so the
 * pricing lines can show on the create form before anything is stored.
 *
 * @param {number|null} quantity       The opening quantity, as a number.
 * @param {number|null} costPerUnit    The typed cost, as a number, or null when blank.
 * @returns {object|null}
 */
export function costSummaryFromOpeningStock(quantity, costPerUnit) {
  if (typeof quantity !== 'number' || !Number.isFinite(quantity) || !(quantity > 0)) return null;
  if (typeof costPerUnit !== 'number' || !Number.isFinite(costPerUnit) || costPerUnit < 0) {
    return { latestCost: null, averageKnownCost: null, knownCostQuantity: 0, totalQuantity: quantity, coverage: 'none' };
  }
  return { latestCost: costPerUnit, averageKnownCost: costPerUnit, knownCostQuantity: quantity, totalQuantity: quantity, coverage: 'complete' };
}
