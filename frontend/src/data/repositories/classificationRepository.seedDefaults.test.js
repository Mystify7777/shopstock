import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createDatabase } from '../db/schema.js';
import {
  createClassificationRepository,
  UnknownEntityTypeError,
  InvalidClassificationError
} from './classificationRepository.js';
import { buildDefaultClassifications } from '../../domain/classification/defaultClassifications.js';

// seedDefaults adds the starting lists ONCE, atomically (#33A). Real Dexie over
// fake-indexeddb; nothing is mocked except the deliberate write failures.

const FLAG = 'classificationDefaultsSeeded';
const records = buildDefaultClassifications();
const TOTAL = records.length; // 23
const seed = (repo) => repo.seedDefaults({ flagKey: FLAG, records: buildDefaultClassifications() });

let db;
let repo;
beforeEach(() => {
  db = createDatabase();
  repo = createClassificationRepository(db);
});
afterEach(async () => {
  if (db.isOpen()) db.close();
  await db.delete();
});

const counts = async (database = db) => ({
  units: await database.units.count(),
  categories: await database.categories.count(),
  locations: await database.locations.count(),
  tags: await database.tags.count(),
  queue: await database.syncQueue.count(),
  settings: await database.settings.count()
});

describe('seeding a fresh database', () => {
  it('writes every default to its own table, one queue entry each, and sets the flag', async () => {
    const result = await seed(repo);
    expect(result).toEqual({ seeded: true, added: TOTAL, skipped: 0 });
    expect(await counts()).toEqual({ units: 9, categories: 9, locations: 5, tags: 0, queue: TOTAL, settings: 1 });

    expect(await db.categories.get('default-category-pulses')).toEqual({ id: 'default-category-pulses', name: 'Pulses', archived: false, isDefault: true });
    expect((await db.settings.get(FLAG)).value).toBe(true);

    const queue = await db.syncQueue.toArray();
    expect(queue.every((entry) => entry.status === 'pending' && entry.operation === 'upsert')).toBe(true);
    expect(new Set(queue.map((entry) => entry.entityType))).toEqual(new Set(['unit', 'category', 'location']));
    const spices = queue.find((entry) => entry.entityId === 'default-category-spices');
    expect(spices.payload).toMatchObject({ id: 'default-category-spices', name: 'Spices', isDefault: true });
  });
});

describe('once is once', () => {
  it('a second call does nothing: no rows, no queue entries', async () => {
    await seed(repo);
    const before = await counts();
    expect(await seed(repo)).toEqual({ seeded: false, added: 0, skipped: 0 });
    expect(await counts()).toEqual(before);
  });

  it('a default the user deleted does not come back', async () => {
    await seed(repo);
    await db.categories.delete('default-category-snacks');
    await seed(repo);
    expect(await db.categories.get('default-category-snacks')).toBeUndefined();
    expect(await db.categories.count()).toBe(8);
  });

  it('a default the user renamed is left as the user made it', async () => {
    await seed(repo);
    await db.categories.update('default-category-snacks', { name: 'Biscuits and snacks' });
    await seed(repo);
    expect((await db.categories.get('default-category-snacks')).name).toBe('Biscuits and snacks');
  });
});

describe('existing user data is preserved', () => {
  it('skips a default whose name already exists, ignoring case and surrounding spaces, and leaves the user record untouched', async () => {
    const mine = { id: 'user-1', name: '  snacks ', archived: false, isDefault: false };
    await db.categories.add(mine);
    const result = await seed(repo);
    expect(result).toEqual({ seeded: true, added: TOTAL - 1, skipped: 1 });
    expect(await db.categories.get('default-category-snacks')).toBeUndefined();
    expect(await db.categories.get('user-1')).toEqual(mine);
    expect((await db.syncQueue.toArray()).some((entry) => entry.entityId === 'default-category-snacks')).toBe(false);
  });

  it('extra spaces between words are ignored too, but a name with the space removed is a different name', async () => {
    await db.categories.add({ id: 'u-a', name: 'PERSONAL    care', archived: false, isDefault: false });
    await db.categories.add({ id: 'u-b', name: 'Spice  Rack', archived: false, isDefault: false });
    await db.categories.add({ id: 'u-c', name: 'Pulse s', archived: false, isDefault: false });
    const result = await seed(repo);
    expect(result.skipped).toBe(1); // only "Personal Care"
    expect(await db.categories.get('default-category-personal-care')).toBeUndefined();
    expect(await db.categories.get('default-category-pulses')).toBeDefined(); // "Pulse s" is not "Pulses"
  });

  it('an archived record with the same name also counts as existing', async () => {
    await db.units.add({ id: 'u1', name: 'KG', archived: true, isDefault: false });
    const result = await seed(repo);
    expect(result.skipped).toBe(1);
    expect(await db.units.get('default-unit-kg')).toBeUndefined();
  });

  it('a record that already holds a default id (under another name) is skipped, not an error', async () => {
    await db.categories.add({ id: 'default-category-snacks', name: 'Something else', archived: false, isDefault: false });
    const result = await seed(repo);
    expect(result).toEqual({ seeded: true, added: TOTAL - 1, skipped: 1 });
    expect((await db.categories.get('default-category-snacks')).name).toBe('Something else');
  });

  it('names are compared within each list only: a location called Groceries does not block the category', async () => {
    await db.locations.add({ id: 'l1', name: 'Groceries', archived: false, isDefault: false });
    await seed(repo);
    expect(await db.categories.get('default-category-groceries')).toBeDefined();
  });
});

describe('concurrent callers', () => {
  it('two simultaneous calls on one connection seed exactly once', async () => {
    const [a, b] = await Promise.all([seed(repo), seed(repo)]);
    expect([a.seeded, b.seeded].sort()).toEqual([false, true]);
    expect(await counts()).toEqual({ units: 9, categories: 9, locations: 5, tags: 0, queue: TOTAL, settings: 1 });
  });

  it('two tabs (two connections to the same database) seed exactly once', async () => {
    const otherTab = createDatabase();
    try {
      await otherTab.open();
      const otherRepo = createClassificationRepository(otherTab);
      const [a, b] = await Promise.all([seed(repo), seed(otherRepo)]);
      expect([a.seeded, b.seeded].sort()).toEqual([false, true]);
      expect(await counts()).toEqual({ units: 9, categories: 9, locations: 5, tags: 0, queue: TOTAL, settings: 1 });
    } finally {
      otherTab.close();
    }
  });
});

describe('atomicity: a failure at any write leaves nothing behind', () => {
  // Make the nth call of table[method] throw, then run the seed.
  async function failAt(table, method, nth) {
    let calls = 0;
    const original = table[method].bind(table);
    table[method] = async (...args) => {
      calls += 1;
      if (calls === nth) throw new Error(`forced failure at ${method} #${nth}`);
      return original(...args);
    };
    try {
      await expect(seed(repo)).rejects.toThrow('forced failure');
    } finally {
      table[method] = original;
    }
  }

  const nothingPersisted = async () =>
    expect(await counts()).toEqual({ units: 0, categories: 0, locations: 0, tags: 0, queue: 0, settings: 0 });

  const boundaries = [
    ['the first unit write', () => db.units, 'add', 1],
    ['a category write in the middle', () => db.categories, 'add', 4],
    ['the last location write', () => db.locations, 'add', 5],
    ['the first queue entry', () => db.syncQueue, 'add', 1],
    ['a queue entry in the middle', () => db.syncQueue, 'add', 12],
    ['the last queue entry', () => db.syncQueue, 'add', TOTAL],
    ['the flag write', () => db.settings, 'put', 1]
  ];

  for (const [label, table, method, nth] of boundaries) {
    it(`rolls everything back when ${label} fails, and a later seed still succeeds`, async () => {
      await failAt(table(), method, nth);
      await nothingPersisted();
      expect(await seed(repo)).toEqual({ seeded: true, added: TOTAL, skipped: 0 });
      expect((await counts()).queue).toBe(TOTAL);
    });
  }
});

describe('input validation (nothing is written)', () => {
  it('rejects a missing flag key, a non-array records value, an unknown list and a malformed record', async () => {
    await expect(repo.seedDefaults({ records })).rejects.toThrow(InvalidClassificationError);
    await expect(repo.seedDefaults({ flagKey: FLAG, records: 'no' })).rejects.toThrow(InvalidClassificationError);
    await expect(repo.seedDefaults({ flagKey: FLAG, records: [{ type: 'colour', classification: { id: 'x', name: 'Red' } }] })).rejects.toThrow(UnknownEntityTypeError);
    await expect(repo.seedDefaults({ flagKey: FLAG, records: [{ type: 'unit', classification: { name: 'No id' } }] })).rejects.toThrow(InvalidClassificationError);
    expect(await counts()).toEqual({ units: 0, categories: 0, locations: 0, tags: 0, queue: 0, settings: 0 });
  });
});
