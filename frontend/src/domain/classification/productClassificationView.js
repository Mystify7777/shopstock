// What a product page may say about where a product fits, from the ids the product holds
// and the shop's lists. A product stores only ids, so this turns them into names.
//
// Handled so that nothing breaks and nothing is made up:
//   - an ARCHIVED record is still named, marked "(archived)": the product does still hold it;
//   - an id with no record, or a record with no usable name, is LEFT OUT. A raw id is never
//     shown as if it were a name. (The edit form, where it can be taken off, says "Removed
//     <thing>" instead; this is a place to read, not to fix.)
//   - no lists, or lists in the wrong shape, means nothing to show, not an error.
//
// Pure: no React, no database.

/**
 * @typedef {{ id: string, label: string }} NamedReference
 * @typedef {{ category: string|null, unit: string|null, locations: NamedReference[], tags: NamedReference[] }} ClassificationView
 */

const nameOf = (record) => (typeof record?.name === 'string' ? record.name.trim() : '');

function labelFor(records, id) {
  if (typeof id !== 'string' || id === '' || !Array.isArray(records)) return null;
  const record = records.find((candidate) => candidate?.id === id);
  const name = nameOf(record);
  if (name === '') return null;
  return record.archived === true ? `${name} (archived)` : name;
}

function labelsFor(records, ids) {
  if (!Array.isArray(ids)) return [];
  const seen = new Set();
  const out = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const label = labelFor(records, id);
    if (label !== null) out.push({ id, label });
  }
  return out;
}

/**
 * @param {object} product
 * @param {{ category?: object[], unit?: object[], location?: object[], tag?: object[] }|null|undefined} lists
 * @returns {ClassificationView}
 */
export function describeClassifications(product, lists) {
  const source = lists && typeof lists === 'object' ? lists : {};
  return {
    category: labelFor(source.category, product?.categoryId),
    unit: labelFor(source.unit, product?.unitId),
    locations: labelsFor(source.location, product?.locationIds),
    tags: labelsFor(source.tag, product?.tagIds)
  };
}

/** True when there is anything in the view to show. */
export function hasClassificationToShow(view) {
  return view.category !== null || view.locations.length > 0 || view.tags.length > 0;
}
