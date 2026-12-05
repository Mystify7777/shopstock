import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createDatabase } from '../data/db/schema.js';
import { createClassificationRepository } from '../data/repositories/classificationRepository.js';
import { createDefaultClassificationSeeder, DEFAULTS_SEEDED_FLAG } from './defaultClassificationSeeder.js';

let db;
beforeEach(() => {
  db = createDatabase();
});
afterEach(async () => {
  if (db.isOpen()) db.close();
  await db.delete();
});

describe('createDefaultClassificationSeeder', () => {
  it('requires a classification repository', () => {
    expect(() => createDefaultClassificationSeeder()).toThrow(TypeError);
    expect(() => createDefaultClassificationSeeder({})).toThrow(TypeError);
  });

  it('seeds the starting lists once, through the real repository, and records the flag', async () => {
    const seeder = createDefaultClassificationSeeder(createClassificationRepository(db));
    expect(await seeder.seedIfNeeded()).toEqual({ seeded: true, added: 23, skipped: 0 });
    expect((await db.settings.get(DEFAULTS_SEEDED_FLAG)).value).toBe(true);
    expect(await seeder.seedIfNeeded()).toEqual({ seeded: false, added: 0, skipped: 0 });
    expect(await db.categories.count()).toBe(9);
  });
});
