import { describe, it, expect } from 'vitest';
import {
  OPENING_STOCK_MESSAGES,
  parseNumberInput,
  emptyFormValues,
  formValuesFromProduct,
  validateFormValues,
  messagesInFieldOrder,
  buildCreateInput,
  buildEditPatch,
  computePricingView,
  costSummaryFromOpeningStock,
  usableCostSummary
} from './productFormModel.js';
import { PRODUCT_MESSAGES, validateProduct } from './productValidation.js';
import { createProduct } from './productFactory.js';
import { createAddStockEvent } from '../stock/stockEventFactory.js';

const filled = (overrides = {}) => ({ ...emptyFormValues('2026-12-04'), name: 'Parle-G', ...overrides });

describe('parseNumberInput', () => {
  it.each([
    ['', { blank: true, valid: true, value: null }],
    ['   ', { blank: true, valid: true, value: null }],
    [null, { blank: true, valid: true, value: null }],
    [undefined, { blank: true, valid: true, value: null }],
    ['0', { blank: false, valid: true, value: 0 }],
    ['10', { blank: false, valid: true, value: 10 }],
    [' 8.50 ', { blank: false, valid: true, value: 8.5 }],
    ['.5', { blank: false, valid: true, value: 0.5 }],
    ['12.', { blank: false, valid: true, value: 12 }],
    ['-3', { blank: false, valid: true, value: -3 }],
    ['1,5', { blank: false, valid: false, value: null }],
    ['1,200', { blank: false, valid: false, value: null }],
    ['1e3', { blank: false, valid: false, value: null }],
    ['abc', { blank: false, valid: false, value: null }],
    ['10 kg', { blank: false, valid: false, value: null }],
    ['--1', { blank: false, valid: false, value: null }],
    ['.', { blank: false, valid: false, value: null }]
  ])('%j', (text, expected) => {
    expect(parseNumberInput(text)).toEqual(expected);
  });

  describe('overflow: a run of digits that converts to Infinity is not a number', () => {
    const invalid = { blank: false, valid: false, value: null };

    it('rejects digit strings that overflow, positive and negative, with and without a decimal part', () => {
      expect(parseNumberInput('9'.repeat(400))).toEqual(invalid);
      expect(parseNumberInput(`-${'9'.repeat(400)}`)).toEqual(invalid);
      expect(parseNumberInput(`${'9'.repeat(400)}.5`)).toEqual(invalid);
      expect(parseNumberInput(`1${'0'.repeat(309)}`)).toEqual(invalid); // 1e309
      expect(parseNumberInput(`0.${'0'.repeat(400)}1`).valid).toBe(true); // underflow to 0 is finite
    });

    it('still accepts large numbers that are finite', () => {
      expect(parseNumberInput(`1${'0'.repeat(20)}`)).toEqual({ blank: false, valid: true, value: 1e20 });
      expect(parseNumberInput(`1${'0'.repeat(308)}`)).toEqual({ blank: false, valid: true, value: 1e308 });
    });

    it('never returns a non-finite value, whatever it is given', () => {
      for (const text of ['9'.repeat(400), '-' + '9'.repeat(400), '1' + '0'.repeat(309), '5', '-5', '0.25', '1e5', 'Infinity', 'NaN']) {
        const { valid, value } = parseNumberInput(text);
        if (valid) expect(Number.isFinite(value) || value === null).toBe(true);
      }
    });
  });
});

describe('form values', () => {
  it('a blank form has no opening stock and today as the purchase date', () => {
    expect(emptyFormValues('2026-12-04')).toMatchObject({ name: '', openingQuantity: '', openingCost: '', openingPurchaseDate: '2026-12-04', lowStockDisabled: false, locationIds: [], tagIds: [] });
  });

  it('are built from a product as text, with empty strings for missing values and copies of the lists', () => {
    const { product } = createProduct({ name: 'Parle-G', notes: 'n', categoryId: 'c1', unitId: 'u1', locationIds: ['l1'], tagIds: ['t1'], sellingPrice: 10.5, marginOverride: 0, lowStockThreshold: 0, lowStockDisabled: true });
    const values = formValuesFromProduct(product);
    expect(values).toMatchObject({ name: 'Parle-G', notes: 'n', categoryId: 'c1', unitId: 'u1', locationIds: ['l1'], tagIds: ['t1'], sellingPrice: '10.5', marginOverride: '0', lowStockThreshold: '0', lowStockDisabled: true });
    values.locationIds.push('x');
    expect(product.locationIds).toEqual(['l1']);

    const bare = formValuesFromProduct(createProduct({ name: 'Bare' }).product);
    expect(bare).toMatchObject({ categoryId: '', unitId: '', sellingPrice: '', marginOverride: '', lowStockThreshold: '', lowStockDisabled: false });
  });

  it('a photo-only product has an empty name in the form', () => {
    expect(formValuesFromProduct({ name: null, photoRef: 'p', locationIds: [], tagIds: [] }).name).toBe('');
  });
});

describe('validateFormValues', () => {
  const check = (values, options = { mode: 'create' }) => validateFormValues(values, options);

  it('a name alone is valid, for create and for edit', () => {
    expect(check(filled()).errors).toEqual({});
    expect(check(filled(), { mode: 'edit' }).errors).toEqual({});
  });

  it('every optional field blank is valid', () => {
    expect(check(filled({ notes: '', sellingPrice: '', marginOverride: '', lowStockThreshold: '' })).errors).toEqual({});
  });

  it('a missing name is an error unless the product already has a photo', () => {
    expect(check(filled({ name: '  ' })).errors.name).toBe(PRODUCT_MESSAGES.needsNameOrPhoto);
    expect(check(filled({ name: '' }), { mode: 'edit', hasPhoto: true }).errors).toEqual({});
  });

  it('selling price: a number, not negative; zero is allowed', () => {
    expect(check(filled({ sellingPrice: 'ten' })).errors.sellingPrice).toBe(PRODUCT_MESSAGES.sellingPriceNumber);
    expect(check(filled({ sellingPrice: '-1' })).errors.sellingPrice).toBe(PRODUCT_MESSAGES.sellingPriceNegative);
    expect(check(filled({ sellingPrice: '0' })).errors).toEqual({});
    expect(check(filled({ sellingPrice: '10.50' })).errors).toEqual({});
  });

  it('margin: a number below 100; negative is allowed (a loss-leader)', () => {
    expect(check(filled({ marginOverride: 'x' })).errors.marginOverride).toBe(PRODUCT_MESSAGES.marginNumber);
    expect(check(filled({ marginOverride: '-5' })).errors).toEqual({});
    expect(check(filled({ marginOverride: '100' })).errors.marginOverride).toBe(PRODUCT_MESSAGES.marginTooHigh);
    expect(check(filled({ marginOverride: '150' })).errors.marginOverride).toBe(PRODUCT_MESSAGES.marginTooHigh);
    expect(check(filled({ marginOverride: '0' })).errors).toEqual({});
    expect(check(filled({ marginOverride: '99.9' })).errors).toEqual({});
  });

  it('low-stock threshold: a number, not negative, zero allowed; still checked when warnings are switched off', () => {
    expect(check(filled({ lowStockThreshold: 'few' })).errors.lowStockThreshold).toBe(PRODUCT_MESSAGES.thresholdNumber);
    expect(check(filled({ lowStockThreshold: '-2' })).errors.lowStockThreshold).toBe(PRODUCT_MESSAGES.thresholdNegative);
    expect(check(filled({ lowStockThreshold: '0' })).errors).toEqual({});
    expect(check(filled({ lowStockThreshold: 'few', lowStockDisabled: true })).errors.lowStockThreshold).toBe(PRODUCT_MESSAGES.thresholdNumber);
  });

  describe('opening stock (create only)', () => {
    it('a quantity alone is valid; the purchase date defaults to a valid one', () => {
      expect(check(filled({ openingQuantity: '24' })).errors).toEqual({});
      expect(check(filled({ openingQuantity: '2.5' })).errors).toEqual({});
    });

    it.each(['0', '-3', 'lots'])('a quantity of %j is an error', (openingQuantity) => {
      expect(check(filled({ openingQuantity })).errors.openingQuantity).toBe(OPENING_STOCK_MESSAGES.quantity);
    });

    it('a cost must be a non-negative number or blank', () => {
      expect(check(filled({ openingQuantity: '5', openingCost: 'cheap' })).errors.openingCost).toBe(OPENING_STOCK_MESSAGES.cost);
      expect(check(filled({ openingQuantity: '5', openingCost: '-1' })).errors.openingCost).toBe(OPENING_STOCK_MESSAGES.cost);
      expect(check(filled({ openingQuantity: '5', openingCost: '0' })).errors).toEqual({});
      expect(check(filled({ openingQuantity: '5', openingCost: '8.5' })).errors).toEqual({});
    });

    it('the purchase date must be a real date once there is a quantity', () => {
      expect(check(filled({ openingQuantity: '5', openingPurchaseDate: '2026-02-31' })).errors.openingPurchaseDate).toBe(OPENING_STOCK_MESSAGES.purchaseDate);
      expect(check(filled({ openingQuantity: '5', openingPurchaseDate: '' })).errors.openingPurchaseDate).toBe(OPENING_STOCK_MESSAGES.purchaseDate);
      expect(check(filled({ openingQuantity: '', openingPurchaseDate: '' })).errors).toEqual({});
    });

    it('a cost with no quantity is an error, never silently dropped', () => {
      expect(check(filled({ openingQuantity: '', openingCost: '8.5' })).errors.openingQuantity).toBe(OPENING_STOCK_MESSAGES.quantityMissing);
    });

    it('is not checked at all on an edit', () => {
      expect(check(filled({ openingQuantity: 'junk', openingCost: 'junk' }), { mode: 'edit' }).errors).toEqual({});
    });
  });

  describe('an overflowing number is reported like any other non-number', () => {
    const huge = '9'.repeat(400);

    it('selling price, margin and threshold', () => {
      const { errors } = check(filled({ sellingPrice: huge, marginOverride: huge, lowStockThreshold: `-${huge}` }));
      expect(errors.sellingPrice).toBe(PRODUCT_MESSAGES.sellingPriceNumber);
      expect(errors.marginOverride).toBe(PRODUCT_MESSAGES.marginNumber);
      expect(errors.lowStockThreshold).toBe(PRODUCT_MESSAGES.thresholdNumber);
    });

    it('opening quantity and cost', () => {
      const { errors } = check(filled({ openingQuantity: huge, openingCost: huge }));
      expect(errors.openingQuantity).toBe(OPENING_STOCK_MESSAGES.quantity);
      expect(errors.openingCost).toBe(OPENING_STOCK_MESSAGES.cost);
    });

    it('a cost that overflows with no quantity is still an error', () => {
      expect(check(filled({ openingQuantity: '', openingCost: huge })).errors.openingCost).toBe(OPENING_STOCK_MESSAGES.cost);
    });

    it('so nothing infinite can reach buildCreateInput after validation', () => {
      const values = filled({ sellingPrice: huge });
      expect(check(values).errors.sellingPrice).toBeDefined();
      const clean = filled({ sellingPrice: '1' + '0'.repeat(20) });
      expect(check(clean).errors).toEqual({});
      expect(buildCreateInput(clean).fields.sellingPrice).toBe(1e20);
    });
  });

  it('messages lists each distinct message once, in field order', () => {
    const { errors, messages } = check(filled({ name: '', sellingPrice: '-1', marginOverride: '120', openingQuantity: '0' }));
    expect(Object.keys(errors).sort()).toEqual(['marginOverride', 'name', 'openingQuantity', 'sellingPrice']);
    expect(messages).toEqual([
      PRODUCT_MESSAGES.needsNameOrPhoto,
      PRODUCT_MESSAGES.sellingPriceNegative,
      PRODUCT_MESSAGES.marginTooHigh,
      OPENING_STOCK_MESSAGES.quantity
    ]);
  });
});

describe('the messages never drift from the domain\'s own', () => {
  it('PRODUCT_MESSAGES are exactly what validateProduct returns', () => {
    const errorsFor = (fields) => validateProduct({ name: 'X', ...fields });
    expect(errorsFor({ sellingPrice: 'x' })).toEqual([PRODUCT_MESSAGES.sellingPriceNumber]);
    expect(errorsFor({ sellingPrice: -1 })).toEqual([PRODUCT_MESSAGES.sellingPriceNegative]);
    expect(errorsFor({ marginOverride: 'x' })).toEqual([PRODUCT_MESSAGES.marginNumber]);
    expect(errorsFor({ marginOverride: -1 })).toEqual([]);
    expect(errorsFor({ marginOverride: 100 })).toEqual([PRODUCT_MESSAGES.marginTooHigh]);
    expect(errorsFor({ lowStockThreshold: 'x' })).toEqual([PRODUCT_MESSAGES.thresholdNumber]);
    expect(errorsFor({ lowStockThreshold: -1 })).toEqual([PRODUCT_MESSAGES.thresholdNegative]);
    expect(validateProduct({})).toEqual([PRODUCT_MESSAGES.needsNameOrPhoto]);
  });

  it('OPENING_STOCK_MESSAGES are exactly what the stock event factory returns', () => {
    expect(createAddStockEvent({ productId: 'p', quantity: 0 }).errors).toContain(OPENING_STOCK_MESSAGES.quantity);
    expect(createAddStockEvent({ productId: 'p', quantity: 1, costPerUnit: -1 }).errors).toContain(OPENING_STOCK_MESSAGES.cost);
    expect(createAddStockEvent({ productId: 'p', quantity: 1, purchaseDate: '2026-02-31' }).errors).toContain(OPENING_STOCK_MESSAGES.purchaseDate);
  });
});

describe('buildCreateInput', () => {
  it('a name alone: every other field is empty or null, there is no opening stock, and there is never a quantity key', () => {
    const { fields, openingStock } = buildCreateInput(filled({ name: '  Parle-G  ' }));
    expect(fields).toEqual({
      name: 'Parle-G', notes: '', categoryId: null, unitId: null, locationIds: [], tagIds: [],
      sellingPrice: null, marginOverride: null, lowStockThreshold: null, lowStockDisabled: false
    });
    expect(Object.hasOwn(fields, 'quantity')).toBe(false);
    expect(openingStock).toBeNull();
  });

  it('every field typed in becomes the right type', () => {
    const { fields, openingStock } = buildCreateInput(filled({
      notes: 'Best seller', categoryId: 'c1', unitId: 'u1', locationIds: ['l1', 'l2'], tagIds: ['t1'],
      sellingPrice: '10.50', marginOverride: '20', lowStockThreshold: '0', lowStockDisabled: true,
      openingQuantity: '24', openingCost: '8.50', openingPurchaseDate: '2026-12-01'
    }));
    expect(fields).toMatchObject({ notes: 'Best seller', categoryId: 'c1', unitId: 'u1', locationIds: ['l1', 'l2'], tagIds: ['t1'], sellingPrice: 10.5, marginOverride: 20, lowStockThreshold: 0, lowStockDisabled: true });
    expect(openingStock).toEqual({ quantity: 24, costPerUnit: 8.5, purchaseDate: '2026-12-01' });
  });

  it('an opening quantity with no cost has an unknown cost, not zero', () => {
    expect(buildCreateInput(filled({ openingQuantity: '3' })).openingStock).toEqual({ quantity: 3, costPerUnit: null, purchaseDate: '2026-12-04' });
    expect(buildCreateInput(filled({ openingQuantity: '3', openingCost: '0' })).openingStock.costPerUnit).toBe(0);
  });

  it('what it builds is accepted by the domain factory without errors', () => {
    const { fields } = buildCreateInput(filled({ categoryId: 'c1', locationIds: ['l1'], sellingPrice: '9', marginOverride: '25', lowStockThreshold: '4' }));
    expect(createProduct(fields).errors).toEqual([]);
  });

  it('removes repeated ids from the lists it builds', () => {
    const { fields } = buildCreateInput(filled({ locationIds: ['l1', 'l1', 'l2'], tagIds: ['t', 't'] }));
    expect(fields.locationIds).toEqual(['l1', 'l2']);
    expect(fields.tagIds).toEqual(['t']);
  });

  it('copies the lists', () => {
    const values = filled({ locationIds: ['l1'] });
    const { fields } = buildCreateInput(values);
    fields.locationIds.push('x');
    expect(values.locationIds).toEqual(['l1']);
  });
});

describe('buildEditPatch: changed fields only', () => {
  const rich = () => createProduct({
    name: 'Parle-G', notes: 'Best seller', categoryId: 'c1', unitId: 'u1', locationIds: ['l1', 'l2'], tagIds: ['t1', 't2'],
    sellingPrice: 10.5, marginOverride: 20, lowStockThreshold: 3, lowStockDisabled: false
  }).product;

  it('opening a product and saving it unchanged gives an EMPTY patch, field by field', () => {
    const product = rich();
    expect(buildEditPatch(product, formValuesFromProduct(product))).toEqual({});
  });

  it('an empty patch also for zeros, nulls, a photo-only product and a bare product', () => {
    const zeros = createProduct({ name: 'Z', sellingPrice: 0, marginOverride: 0, lowStockThreshold: 0 }).product;
    expect(buildEditPatch(zeros, formValuesFromProduct(zeros))).toEqual({});
    const bare = createProduct({ name: 'Bare' }).product;
    expect(buildEditPatch(bare, formValuesFromProduct(bare))).toEqual({});
    const photoOnly = { ...bare, name: null, photoRef: 'photo-1' };
    expect(buildEditPatch(photoOnly, formValuesFromProduct(photoOnly))).toEqual({});
  });

  it.each([
    ['name', { name: ' Parle-G Gold ' }, { name: 'Parle-G Gold' }],
    ['notes', { notes: 'Changed' }, { notes: 'Changed' }],
    ['categoryId', { categoryId: 'c2' }, { categoryId: 'c2' }],
    ['unitId', { unitId: 'u2' }, { unitId: 'u2' }],
    ['sellingPrice', { sellingPrice: '12' }, { sellingPrice: 12 }],
    ['marginOverride', { marginOverride: '25.5' }, { marginOverride: 25.5 }],
    ['lowStockThreshold', { lowStockThreshold: '8' }, { lowStockThreshold: 8 }],
    ['lowStockDisabled', { lowStockDisabled: true }, { lowStockDisabled: true }]
  ])('changing only %s puts only that field in the patch', (_label, change, expected) => {
    const product = rich();
    expect(buildEditPatch(product, { ...formValuesFromProduct(product), ...change })).toEqual(expected);
  });

  it('clearing a value sends null; clearing the category sends null', () => {
    const product = rich();
    const values = { ...formValuesFromProduct(product), sellingPrice: '', marginOverride: '', lowStockThreshold: '', categoryId: '', unitId: '' };
    expect(buildEditPatch(product, values)).toEqual({ sellingPrice: null, marginOverride: null, lowStockThreshold: null, categoryId: null, unitId: null });
  });

  it('lists are compared by content: the same members in another order are unchanged; added or removed members are a change', () => {
    const product = rich();
    const base = formValuesFromProduct(product);
    expect(buildEditPatch(product, { ...base, locationIds: ['l2', 'l1'], tagIds: ['t2', 't1'] })).toEqual({});
    expect(buildEditPatch(product, { ...base, locationIds: ['l1'] })).toEqual({ locationIds: ['l1'] });
    expect(buildEditPatch(product, { ...base, tagIds: ['t1', 't2', 't3'] })).toEqual({ tagIds: ['t1', 't2', 't3'] });
    expect(buildEditPatch(product, { ...base, tagIds: [] })).toEqual({ tagIds: [] });
  });

  it('lists are compared as sets: a repeated id cannot make two different lists look equal', () => {
    const product = createProduct({ name: 'X', locationIds: ['a', 'b'], tagIds: ['a', 'b'] }).product;
    const base = formValuesFromProduct(product);
    // Same length, every member of the first is in the second, yet the lists differ.
    expect(buildEditPatch(product, { ...base, locationIds: ['a', 'a'] })).toEqual({ locationIds: ['a'] });
    expect(buildEditPatch(product, { ...base, tagIds: ['b', 'b'] })).toEqual({ tagIds: ['b'] });
  });

  it('a repeated id is never sent: it is removed from what is saved', () => {
    const product = createProduct({ name: 'X', locationIds: ['a'] }).product;
    const base = formValuesFromProduct(product);
    expect(buildEditPatch(product, { ...base, locationIds: ['a', 'b', 'b', 'a'] })).toEqual({ locationIds: ['a', 'b'] });
  });

  it('a stored list with a repeated id, shown once in the form, is not treated as a change', () => {
    const stored = { ...createProduct({ name: 'X' }).product, locationIds: ['a', 'a'], tagIds: ['t', 't', 't'] };
    expect(buildEditPatch(stored, { ...formValuesFromProduct(stored), locationIds: ['a'], tagIds: ['t'] })).toEqual({});
  });

  it('a stored id that is not in any list (an archived or removed record) is kept, never discarded', () => {
    const product = createProduct({ name: 'X', categoryId: 'gone', locationIds: ['gone-l'], tagIds: ['gone-t'] }).product;
    expect(buildEditPatch(product, formValuesFromProduct(product))).toEqual({});
  });

  it('several changes together, and nothing else', () => {
    const product = rich();
    const patch = buildEditPatch(product, { ...formValuesFromProduct(product), notes: 'n2', sellingPrice: '11', tagIds: ['t1'] });
    expect(patch).toEqual({ notes: 'n2', sellingPrice: 11, tagIds: ['t1'] });
  });

  it('never contains quantity, id or timestamps', () => {
    const product = rich();
    const patch = buildEditPatch(product, { ...formValuesFromProduct(product), name: 'Other', notes: 'x' });
    for (const key of ['quantity', 'id', 'createdAt', 'updatedAt', 'archived']) expect(Object.hasOwn(patch, key)).toBe(false);
  });
});

describe('computePricingView', () => {
  const complete = { latestCost: 8.5, averageKnownCost: 8.5, knownCostQuantity: 24, totalQuantity: 24, coverage: 'complete' };
  const partial = { latestCost: 55, averageKnownCost: 51.666666666666664, knownCostQuantity: 30, totalQuantity: 35, coverage: 'partial' };

  it('complete coverage: the average, the current margin from the price, and a suggestion at the target margin', () => {
    const view = computePricingView({ sellingPrice: 10, marginOverride: 20, costSummary: complete });
    expect(view.coverage).toBe('complete');
    expect(view.averageCostPerUnit).toBe(8.5);
    expect(view.unitsWithoutCost).toBe(0);
    expect(view.estimateCostPerUnit).toBeNull();
    expect(view.currentMargin).toBeCloseTo(15, 9);
    expect(view.suggestedPrice).toBe(10.63);
  });

  it('partial coverage: says how many units the average covers, offers the latest cost only as an estimate for the rest, and suggests from the recorded-cost average', () => {
    const view = computePricingView({ sellingPrice: 65, marginOverride: 20, costSummary: partial });
    expect(view.coverage).toBe('partial');
    expect(view.knownUnits).toBe(30);
    expect(view.totalUnits).toBe(35);
    expect(view.unitsWithoutCost).toBe(5);
    expect(view.estimateCostPerUnit).toBe(55);
    // From the exact recorded-cost average (51.6667 / 0.8), not the rounded 51.67 shown on screen
    // (which would give 64.59) and not the 55 estimate (which would give 68.75).
    expect(view.suggestedPrice).toBe(64.58);
    expect(view.currentMargin).toBeCloseTo(20.51, 1);
  });

  it('no cost information: no average, no margin, no suggestion, no estimate', () => {
    for (const costSummary of [null, undefined, { latestCost: null, averageKnownCost: null, knownCostQuantity: 0, totalQuantity: 6, coverage: 'none' }]) {
      const view = computePricingView({ sellingPrice: 10, marginOverride: 20, costSummary });
      expect(view).toMatchObject({ coverage: 'none', averageCostPerUnit: null, currentMargin: null, suggestedPrice: null, estimateCostPerUnit: null });
    }
    expect(computePricingView()).toMatchObject({ coverage: 'none', suggestedPrice: null, currentMargin: null });
  });

  it('no suggestion without a target margin, and the selling price is never touched by it', () => {
    const view = computePricingView({ sellingPrice: 10, marginOverride: null, costSummary: complete });
    expect(view.suggestedPrice).toBeNull();
    expect(view.currentMargin).toBeCloseTo(15, 9);
  });

  it('an infinite selling price gives no current margin', () => {
    expect(computePricingView({ sellingPrice: Infinity, costSummary: complete }).currentMargin).toBeNull();
    expect(computePricingView({ sellingPrice: NaN, costSummary: complete }).currentMargin).toBeNull();
  });

  it('no current margin without a selling price, or with a price of 0', () => {
    expect(computePricingView({ sellingPrice: null, marginOverride: 20, costSummary: complete }).currentMargin).toBeNull();
    expect(computePricingView({ sellingPrice: 0, marginOverride: 20, costSummary: complete }).currentMargin).toBeNull();
  });

  it('a margin of 100 or more gives no suggestion; zero gives the cost; a negative margin suggests a price below cost', () => {
    for (const marginOverride of [100, 120, NaN, Infinity]) {
      expect(computePricingView({ sellingPrice: 10, marginOverride, costSummary: complete }).suggestedPrice).toBeNull();
    }
    expect(computePricingView({ sellingPrice: 10, marginOverride: 0, costSummary: complete }).suggestedPrice).toBe(8.5);
    expect(computePricingView({ sellingPrice: 10, marginOverride: -10, costSummary: { ...complete, averageKnownCost: 11, latestCost: 11 } }).suggestedPrice).toBe(10);
  });

  it('suggested prices are rounded to whole paise', () => {
    const view = computePricingView({ marginOverride: 20, costSummary: { ...complete, averageKnownCost: 7, latestCost: 7 } });
    expect(view.suggestedPrice).toBe(8.75);
    expect(computePricingView({ marginOverride: 33, costSummary: { ...complete, averageKnownCost: 10, latestCost: 10 } }).suggestedPrice).toBe(14.93);
  });
});

describe('computePricingView does not trust a malformed cost summary', () => {
  const valid = { latestCost: 8.5, averageKnownCost: 8.5, knownCostQuantity: 24, totalQuantity: 24, coverage: 'complete' };
  const validPartial = { latestCost: 55, averageKnownCost: 51.5, knownCostQuantity: 30, totalQuantity: 35, coverage: 'partial' };
  const NOTHING = {
    coverage: 'none', averageCostPerUnit: null, latestCost: null, estimateCostPerUnit: null,
    currentMargin: null, suggestedPrice: null, knownUnits: 0, totalUnits: 0, unitsWithoutCost: 0
  };
  const viewOf = (costSummary) => computePricingView({ sellingPrice: 10, marginOverride: 20, costSummary });

  it('the control: both valid summaries give real figures', () => {
    expect(viewOf(valid).suggestedPrice).toBe(10.63);
    expect(viewOf(validPartial).estimateCostPerUnit).toBe(55);
  });

  it('the review\'s example: an infinite average, known and total gives nothing', () => {
    const view = computePricingView({ marginOverride: 20, costSummary: { coverage: 'complete', averageKnownCost: Infinity, knownCostQuantity: Infinity, totalQuantity: Infinity } });
    expect(view).toMatchObject(NOTHING);
  });

  describe.each([
    ['complete', valid],
    ['partial', validPartial]
  ])('a %s summary with a bad field', (_name, base) => {
    it.each([Infinity, -Infinity, NaN, -1, '8.5', null, undefined, {}])('averageKnownCost %s', (averageKnownCost) => {
      expect(viewOf({ ...base, averageKnownCost })).toMatchObject(NOTHING);
    });

    it.each([Infinity, NaN, -1, '55', null, undefined])('latestCost %s', (latestCost) => {
      expect(viewOf({ ...base, latestCost })).toMatchObject(NOTHING);
    });

    it.each([Infinity, NaN, -1, '24'])('knownCostQuantity %s', (knownCostQuantity) => {
      expect(viewOf({ ...base, knownCostQuantity })).toMatchObject(NOTHING);
    });

    it.each([Infinity, NaN, -1, '24'])('totalQuantity %s', (totalQuantity) => {
      expect(viewOf({ ...base, totalQuantity })).toMatchObject(NOTHING);
    });
  });

  it('counts that contradict each other give nothing', () => {
    expect(viewOf({ ...valid, knownCostQuantity: 30, totalQuantity: 24 })).toMatchObject(NOTHING); // more costed than added
    expect(viewOf({ ...valid, knownCostQuantity: 24.5, totalQuantity: 24 })).toMatchObject(NOTHING);
    expect(viewOf({ ...valid, knownCostQuantity: 0, totalQuantity: 24 })).toMatchObject(NOTHING); // claims complete, none costed
  });

  it('a stated coverage that the counts do not support gives nothing', () => {
    expect(viewOf({ ...valid, knownCostQuantity: 20, totalQuantity: 24 })).toMatchObject(NOTHING); // "complete" with 4 units uncosted
    expect(viewOf({ ...validPartial, knownCostQuantity: 35, totalQuantity: 35 })).toMatchObject(NOTHING); // "partial" with none uncosted
  });

  it('an unrecognised or missing coverage gives nothing', () => {
    for (const coverage of ['full', 'COMPLETE', '', null, undefined, 5, {}]) {
      expect(viewOf({ ...valid, coverage })).toMatchObject(NOTHING);
    }
  });

  it('a summary that is not an object gives nothing', () => {
    for (const bad of [null, undefined, 5, 'complete', true, []]) expect(viewOf(bad)).toMatchObject(NOTHING);
  });

  it('a "none" summary keeps only its unit count, and only when that is a valid count', () => {
    const none = { latestCost: null, averageKnownCost: null, knownCostQuantity: 0, totalQuantity: 6, coverage: 'none' };
    expect(viewOf(none)).toMatchObject({ coverage: 'none', totalUnits: 6, unitsWithoutCost: 6, averageCostPerUnit: null, suggestedPrice: null });
    expect(viewOf({ ...none, totalQuantity: Infinity })).toMatchObject(NOTHING);
    expect(viewOf({ ...none, totalQuantity: -2 })).toMatchObject(NOTHING);
  });

  describe('a "none" summary is checked like any other', () => {
    const none = { latestCost: null, averageKnownCost: null, knownCostQuantity: 0, totalQuantity: 10, coverage: 'none' };

    it('valid: no costed unit and a positive total', () => {
      expect(viewOf(none)).toMatchObject({ coverage: 'none', knownUnits: 0, totalUnits: 10, unitsWithoutCost: 10 });
    });

    it('valid: no costed unit and no units at all', () => {
      expect(viewOf({ ...none, totalQuantity: 0 })).toMatchObject({ coverage: 'none', knownUnits: 0, totalUnits: 0, unitsWithoutCost: 0 });
    });

    it('contradictory: "none" while some units have a recorded cost', () => {
      expect(viewOf({ ...none, knownCostQuantity: 5, totalQuantity: 10 })).toMatchObject(NOTHING);
      expect(viewOf({ ...none, knownCostQuantity: 10, totalQuantity: 10 })).toMatchObject(NOTHING);
      expect(viewOf({ ...none, knownCostQuantity: 0.5, totalQuantity: 10 })).toMatchObject(NOTHING);
    });

    it('contradictory: "none" with more costed units than units in total', () => {
      expect(viewOf({ ...none, knownCostQuantity: 12, totalQuantity: 10 })).toMatchObject(NOTHING);
      expect(viewOf({ ...none, knownCostQuantity: 1, totalQuantity: 0 })).toMatchObject(NOTHING);
    });

    it('a missing knownCostQuantity is not a zero', () => {
      const { knownCostQuantity, ...withoutKnown } = none;
      expect(knownCostQuantity).toBe(0);
      expect(viewOf(withoutKnown)).toMatchObject(NOTHING);
      expect(viewOf({ ...none, knownCostQuantity: undefined })).toMatchObject(NOTHING);
      expect(viewOf({ ...none, knownCostQuantity: null })).toMatchObject(NOTHING);
    });

    it('a missing totalQuantity is not a zero', () => {
      const { totalQuantity, ...withoutTotal } = none;
      expect(totalQuantity).toBe(10);
      expect(viewOf(withoutTotal)).toMatchObject(NOTHING);
      expect(viewOf({ ...none, totalQuantity: undefined })).toMatchObject(NOTHING);
      expect(viewOf({ ...none, totalQuantity: null })).toMatchObject(NOTHING);
    });

    it('both counts missing, or the summary reduced to just its coverage', () => {
      expect(viewOf({ coverage: 'none' })).toMatchObject(NOTHING);
      expect(viewOf({ coverage: 'none', averageKnownCost: null, latestCost: null })).toMatchObject(NOTHING);
    });

    it('a count that is not a finite non-negative number', () => {
      for (const bad of [NaN, Infinity, -1, '0', {}, true]) {
        expect(viewOf({ ...none, knownCostQuantity: bad })).toMatchObject(NOTHING);
        expect(viewOf({ ...none, totalQuantity: bad })).toMatchObject(NOTHING);
      }
    });
  });

  it('a "none" summary never leaks a stray average or latest cost', () => {
    const view = viewOf({ coverage: 'none', averageKnownCost: 99, latestCost: 99, knownCostQuantity: 0, totalQuantity: 6 });
    expect(view).toMatchObject({ averageCostPerUnit: null, latestCost: null, estimateCostPerUnit: null, suggestedPrice: null, currentMargin: null });
  });

  it('floating-point noise between the two counts does not invalidate a good summary', () => {
    const noisy = { ...valid, knownCostQuantity: 0.1 + 0.2, totalQuantity: 0.3 };
    expect(viewOf(noisy).coverage).toBe('complete');
  });

  it('never changes the summary it is given', () => {
    const summary = Object.freeze({ ...valid });
    expect(() => viewOf(summary)).not.toThrow();
  });
});

describe('usableCostSummary, checked directly', () => {
  const none = { latestCost: null, averageKnownCost: null, knownCostQuantity: 0, totalQuantity: 10, coverage: 'none' };

  it('a valid none: no costed unit and a positive total keeps the total', () => {
    expect(usableCostSummary(none)).toEqual({ coverage: 'none', averageKnownCost: null, latestCost: null, knownCostQuantity: 0, totalQuantity: 10 });
  });

  it('a valid none: both counts zero', () => {
    expect(usableCostSummary({ ...none, totalQuantity: 0 })).toEqual({ coverage: 'none', averageKnownCost: null, latestCost: null, knownCostQuantity: 0, totalQuantity: 0 });
  });

  it('none with knownCostQuantity above zero is contradictory', () => {
    expect(usableCostSummary({ ...none, knownCostQuantity: 5, totalQuantity: 10 })).toBeNull();
    expect(usableCostSummary({ ...none, knownCostQuantity: 10, totalQuantity: 10 })).toBeNull();
    expect(usableCostSummary({ ...none, knownCostQuantity: 12, totalQuantity: 10 })).toBeNull(); // and more costed than in total
  });

  it('none with a missing knownCostQuantity is not a summary: a missing count is not a zero', () => {
    const { knownCostQuantity, ...rest } = none;
    expect(knownCostQuantity).toBe(0);
    expect(usableCostSummary(rest)).toBeNull();
    expect(usableCostSummary({ ...none, knownCostQuantity: undefined })).toBeNull();
    expect(usableCostSummary({ ...none, knownCostQuantity: null })).toBeNull();
  });

  it('none with a missing totalQuantity is not a summary either', () => {
    const { totalQuantity, ...rest } = none;
    expect(totalQuantity).toBe(10);
    expect(usableCostSummary(rest)).toBeNull();
    expect(usableCostSummary({ ...none, totalQuantity: undefined })).toBeNull();
    expect(usableCostSummary({ ...none, totalQuantity: null })).toBeNull();
  });

  it('a summary reduced to its coverage, or to nothing, is rejected', () => {
    expect(usableCostSummary({ coverage: 'none' })).toBeNull();
    expect(usableCostSummary({})).toBeNull();
    expect(usableCostSummary(null)).toBeNull();
    expect(usableCostSummary(undefined)).toBeNull();
  });

  it('missing counts are rejected for complete and partial summaries too', () => {
    const complete = { latestCost: 8.5, averageKnownCost: 8.5, knownCostQuantity: 24, totalQuantity: 24, coverage: 'complete' };
    const { knownCostQuantity, ...noKnown } = complete;
    const { totalQuantity, ...noTotal } = complete;
    expect(knownCostQuantity + totalQuantity).toBe(48);
    expect(usableCostSummary(noKnown)).toBeNull();
    expect(usableCostSummary(noTotal)).toBeNull();
    expect(usableCostSummary(complete)).toEqual(complete);
  });

  it('the stated coverage must match the counts in all three states', () => {
    const partial = { latestCost: 55, averageKnownCost: 51.5, knownCostQuantity: 30, totalQuantity: 35, coverage: 'partial' };
    expect(usableCostSummary(partial)).toEqual(partial);
    expect(usableCostSummary({ ...partial, coverage: 'complete' })).toBeNull();
    expect(usableCostSummary({ ...partial, coverage: 'none' })).toBeNull();
    expect(usableCostSummary({ ...none, coverage: 'partial', knownCostQuantity: 0 })).toBeNull();
    expect(usableCostSummary({ ...none, coverage: 'complete' })).toBeNull();
  });
});

describe('costSummaryFromOpeningStock', () => {
  it('quantity and cost: complete coverage for exactly that stock', () => {
    expect(costSummaryFromOpeningStock(24, 8.5)).toEqual({ latestCost: 8.5, averageKnownCost: 8.5, knownCostQuantity: 24, totalQuantity: 24, coverage: 'complete' });
    expect(costSummaryFromOpeningStock(5, 0).coverage).toBe('complete');
  });

  it('quantity without a cost: coverage none, with the units counted', () => {
    expect(costSummaryFromOpeningStock(24, null)).toMatchObject({ coverage: 'none', averageKnownCost: null, totalQuantity: 24, knownCostQuantity: 0 });
  });

  it('no usable quantity: no summary, and an infinite quantity is not usable', () => {
    for (const quantity of [null, 0, -1, NaN, '5', Infinity, -Infinity]) expect(costSummaryFromOpeningStock(quantity, 8.5)).toBeNull();
  });

  it('an unusable cost (negative, NaN, infinite, not a number) is treated as no recorded cost', () => {
    for (const cost of [-1, NaN, Infinity, '8.5', undefined]) {
      expect(costSummaryFromOpeningStock(5, cost)).toMatchObject({ coverage: 'none', averageKnownCost: null, totalQuantity: 5 });
    }
  });
});

describe('messagesInFieldOrder', () => {
  it('lists the messages in the order the fields appear on the form', () => {
    expect(messagesInFieldOrder({ openingQuantity: 'Q', lowStockThreshold: 'T', name: 'N', sellingPrice: 'S', marginOverride: 'M', openingCost: 'C', openingPurchaseDate: 'D' }))
      .toEqual(['N', 'S', 'M', 'T', 'Q', 'C', 'D']);
  });

  it('lists a message once, however many fields share it', () => {
    expect(messagesInFieldOrder({ name: 'Same.', sellingPrice: 'Same.', marginOverride: 'Other.' })).toEqual(['Same.', 'Other.']);
  });

  it('is empty for no problems, and ignores keys that are not fields of the form', () => {
    expect(messagesInFieldOrder({})).toEqual([]);
    expect(messagesInFieldOrder({ notAField: 'x', name: undefined })).toEqual([]);
  });

  it('agrees with what validateFormValues returns', () => {
    const { errors, messages } = validateFormValues({ ...emptyFormValues('2026-12-04'), name: '', sellingPrice: '-1', openingQuantity: '0' }, { mode: 'create' });
    expect(messagesInFieldOrder(errors)).toEqual(messages);
  });
});
