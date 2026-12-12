import { describe, it, expect } from 'vitest';
import { describeClassifications, hasClassificationToShow } from './productClassificationView.js';

const LISTS = {
  category: [{ id: 'cat-1', name: 'Snacks', archived: false }, { id: 'cat-old', name: 'Old category', archived: true }],
  unit: [{ id: 'unit-1', name: 'Packet', archived: false }, { id: 'unit-old', name: 'Dozen', archived: true }],
  location: [
    { id: 'loc-1', name: 'Shelf A2', archived: false },
    { id: 'loc-2', name: 'Back Room', archived: false },
    { id: 'loc-old', name: 'Old shelf', archived: true }
  ],
  tag: [{ id: 'tag-1', name: 'popular', archived: false }, { id: 'tag-2', name: 'seasonal', archived: false }]
};
const product = (fields = {}) => ({ id: 'p1', name: 'Parle-G', ...fields });

describe('describeClassifications', () => {
  it('turns a product\'s ids into names', () => {
    const view = describeClassifications(
      product({ categoryId: 'cat-1', unitId: 'unit-1', locationIds: ['loc-1', 'loc-2'], tagIds: ['tag-2', 'tag-1'] }),
      LISTS
    );
    expect(view).toEqual({
      category: 'Snacks',
      unit: 'Packet',
      locations: [{ id: 'loc-1', label: 'Shelf A2' }, { id: 'loc-2', label: 'Back Room' }],
      tags: [{ id: 'tag-2', label: 'seasonal' }, { id: 'tag-1', label: 'popular' }] // the product's own order
    });
  });

  it('a product with nothing set has nothing to show', () => {
    const view = describeClassifications(product(), LISTS);
    expect(view).toEqual({ category: null, unit: null, locations: [], tags: [] });
    expect(hasClassificationToShow(view)).toBe(false);
  });

  it('names archived records and marks them, because the product still holds them', () => {
    const view = describeClassifications(
      product({ categoryId: 'cat-old', unitId: 'unit-old', locationIds: ['loc-old', 'loc-1'] }),
      LISTS
    );
    expect(view.category).toBe('Old category (archived)');
    expect(view.unit).toBe('Dozen (archived)');
    expect(view.locations).toEqual([{ id: 'loc-old', label: 'Old shelf (archived)' }, { id: 'loc-1', label: 'Shelf A2' }]);
  });

  it('leaves out an id with no record, and never shows the id as a name', () => {
    const view = describeClassifications(
      product({ categoryId: 'gone', unitId: 'gone', locationIds: ['gone', 'loc-1'], tagIds: ['gone-tag'] }),
      LISTS
    );
    expect(view).toEqual({ category: null, unit: null, locations: [{ id: 'loc-1', label: 'Shelf A2' }], tags: [] });
    expect(JSON.stringify(view)).not.toContain('gone');
  });

  it('leaves out a record with no usable name', () => {
    const lists = { ...LISTS, tag: [{ id: 't', name: '   ' }, { id: 'u' }, { id: 'v', name: 42 }, null] };
    expect(describeClassifications(product({ tagIds: ['t', 'u', 'v'] }), lists).tags).toEqual([]);
  });

  it('trims a name', () => {
    const lists = { ...LISTS, category: [{ id: 'c', name: '  Snacks  ' }] };
    expect(describeClassifications(product({ categoryId: 'c' }), lists).category).toBe('Snacks');
  });

  it('shows a repeated id once', () => {
    const view = describeClassifications(product({ locationIds: ['loc-1', 'loc-1', 'loc-2', 'loc-1'] }), LISTS);
    expect(view.locations.map((l) => l.id)).toEqual(['loc-1', 'loc-2']);
  });

  it('shows nothing, and does not throw, when the lists are missing or the wrong shape', () => {
    const empty = { category: null, unit: null, locations: [], tags: [] };
    const p = product({ categoryId: 'cat-1', unitId: 'unit-1', locationIds: ['loc-1'], tagIds: ['tag-1'] });
    for (const lists of [null, undefined, {}, 'lists', 5, { category: 'x', unit: {}, location: null, tag: 7 }]) {
      expect(describeClassifications(p, lists)).toEqual(empty);
    }
  });

  it('shows nothing, and does not throw, when the product\'s fields are the wrong shape', () => {
    const view = describeClassifications(
      { categoryId: 5, unitId: '', locationIds: 'loc-1', tagIds: null },
      LISTS
    );
    expect(view).toEqual({ category: null, unit: null, locations: [], tags: [] });
    expect(describeClassifications(null, LISTS)).toEqual({ category: null, unit: null, locations: [], tags: [] });
    expect(describeClassifications(undefined, LISTS)).toEqual({ category: null, unit: null, locations: [], tags: [] });
  });

  it('does not change the product or the lists', () => {
    const p = Object.freeze(product({ locationIds: Object.freeze(['loc-1']) }));
    const lists = JSON.parse(JSON.stringify(LISTS));
    describeClassifications(p, lists);
    expect(lists).toEqual(LISTS);
  });
});

describe('hasClassificationToShow', () => {
  it('is true for a category, a location or a tag, and not for a unit alone (the unit shows beside the quantity)', () => {
    const base = { category: null, unit: null, locations: [], tags: [] };
    expect(hasClassificationToShow({ ...base, category: 'Snacks' })).toBe(true);
    expect(hasClassificationToShow({ ...base, locations: [{ id: 'l', label: 'L' }] })).toBe(true);
    expect(hasClassificationToShow({ ...base, tags: [{ id: 't', label: 'T' }] })).toBe(true);
    expect(hasClassificationToShow({ ...base, unit: 'Packet' })).toBe(false);
    expect(hasClassificationToShow(base)).toBe(false);
  });
});
