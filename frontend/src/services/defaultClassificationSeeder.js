// Seeds the starting lists (units, categories, locations) once.
//
// "Once" is decided by a flag row in the settings table, read and written inside
// the repository's single transaction (classificationRepository.seedDefaults),
// so it is safe if two startup paths or two tabs call this at the same moment,
// and a default the user later deletes does not come back.
//
// This service only supplies the data; it holds no database logic.

import { buildDefaultClassifications } from '../domain/classification/defaultClassifications.js';

export const DEFAULTS_SEEDED_FLAG = 'classificationDefaultsSeeded';

/**
 * @param {ReturnType<import('../data/repositories/classificationRepository.js').createClassificationRepository>} classificationRepository
 */
export function createDefaultClassificationSeeder(classificationRepository) {
  if (!classificationRepository || typeof classificationRepository.seedDefaults !== 'function') {
    throw new TypeError('createDefaultClassificationSeeder() requires a classificationRepository.');
  }

  /** @returns {Promise<{ seeded: boolean, added: number, skipped: number }>} */
  async function seedIfNeeded() {
    return classificationRepository.seedDefaults({
      flagKey: DEFAULTS_SEEDED_FLAG,
      records: buildDefaultClassifications()
    });
  }

  return { seedIfNeeded };
}
