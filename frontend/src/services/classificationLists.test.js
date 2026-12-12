import { describe, it, expect, vi } from 'vitest';
import { CLASSIFICATION_TYPES, loadClassificationLists } from './classificationLists.js';

describe('loadClassificationLists', () => {
  it('asks for all four lists, archived records included, and keys them by type', async () => {
    const list = vi.fn(async (type) => [{ id: `${type}-1`, name: type }]);
    const lists = await loadClassificationLists({ list });
    expect(CLASSIFICATION_TYPES).toEqual(['category', 'unit', 'location', 'tag']);
    expect(Object.keys(lists)).toEqual(['category', 'unit', 'location', 'tag']);
    expect(lists.unit).toEqual([{ id: 'unit-1', name: 'unit' }]);
    expect(list.mock.calls).toEqual([
      ['category', { includeArchived: true }],
      ['unit', { includeArchived: true }],
      ['location', { includeArchived: true }],
      ['tag', { includeArchived: true }]
    ]);
  });

  it('fails if any list fails, so a screen never shows half of them', async () => {
    const list = vi.fn(async (type) => {
      if (type === 'location') throw new Error('db');
      return [];
    });
    await expect(loadClassificationLists({ list })).rejects.toThrow('db');
  });

  it('fails (rather than throwing synchronously) when there is no service', async () => {
    await expect(loadClassificationLists(undefined)).rejects.toThrow(TypeError);
  });
});
