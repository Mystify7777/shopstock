import { describe, it, expect } from 'vitest';
import {
  DEFAULT_UNITS,
  DEFAULT_CATEGORIES,
  DEFAULT_LOCATIONS,
  buildDefaultClassifications
} from './defaultClassifications.js';

describe('the default lists', () => {
  it('are the PRD defaults, plus Pulses and Spices for categories, and no default tags', () => {
    expect(DEFAULT_UNITS).toEqual(['Piece', 'Packet', 'Box', 'Bottle', 'Dozen', 'Kg', 'g', 'Litre', 'ml']);
    expect(DEFAULT_CATEGORIES).toEqual(['Groceries', 'Snacks', 'Beverages', 'Personal Care', 'Cleaning', 'Stationery', 'Other', 'Pulses', 'Spices']);
    expect(DEFAULT_LOCATIONS).toEqual(['Counter', 'Shelf A1', 'Shelf A2', 'Back Room', 'Other']);
    expect(buildDefaultClassifications().some((r) => r.type === 'tag')).toBe(false);
  });
});

describe('buildDefaultClassifications', () => {
  const records = buildDefaultClassifications();

  it('returns one record per default, each marked as a default and not archived', () => {
    expect(records).toHaveLength(DEFAULT_UNITS.length + DEFAULT_CATEGORIES.length + DEFAULT_LOCATIONS.length);
    for (const { classification } of records) {
      expect(classification).toMatchObject({ archived: false, isDefault: true });
      expect(typeof classification.id).toBe('string');
      expect(classification.name.trim()).toBe(classification.name);
    }
  });

  it('ids are deterministic: the same on every call, so repeated seeding cannot create duplicates', () => {
    expect(buildDefaultClassifications()).toEqual(records);
  });

  it('ids are unique across all lists (the same name in two lists, such as "Other", gets two ids)', () => {
    const ids = records.map((r) => r.classification.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain('default-category-other');
    expect(ids).toContain('default-location-other');
  });

  it('ids are permanent once shipped: spot-check the exact values', () => {
    const byName = (type, name) => records.find((r) => r.type === type && r.classification.name === name).classification.id;
    expect(byName('unit', 'Kg')).toBe('default-unit-kg');
    expect(byName('unit', 'g')).toBe('default-unit-g');
    expect(byName('category', 'Personal Care')).toBe('default-category-personal-care');
    expect(byName('location', 'Shelf A2')).toBe('default-location-shelf-a2');
  });
});
