// The shop's four lists (categories, units, locations, tags), loaded together.
//
// Shared by the screens that need to turn a product's ids into names: the product form
// (to offer the choices and name the current ones) and the product page (to show them).
// Archived records are included, so a stored choice can always be named even after the
// record was archived.

export const CLASSIFICATION_TYPES = Object.freeze(['category', 'unit', 'location', 'tag']);

/**
 * @param {{ list: (type: string, options?: { includeArchived?: boolean }) => Promise<object[]> }} classificationService
 * @returns {Promise<{ category: object[], unit: object[], location: object[], tag: object[] }>}
 */
export async function loadClassificationLists(classificationService) {
  const entries = await Promise.all(
    CLASSIFICATION_TYPES.map(async (type) => [type, await classificationService.list(type, { includeArchived: true })])
  );
  return Object.fromEntries(entries);
}
