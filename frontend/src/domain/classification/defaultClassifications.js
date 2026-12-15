// The starting lists a new shop begins with (#33A): the PRD's defaults plus
// Pulses and Spices (categories). They are conveniences, not restrictions: the
// user can rename, archive or delete any of them and add their own.
//
// Ids are FIXED, not generated. A default therefore has the same id wherever it
// is created, so seeding twice (or on two devices) upserts the same record and
// cannot produce duplicates. These ids are permanent once shipped: never
// renumber or reuse one.
//
// Pure data: no database, no React.

export const DEFAULT_UNITS = ['Piece', 'Packet', 'Box', 'Bottle', 'Dozen', 'Kg', 'g', 'Litre', 'ml'];

export const DEFAULT_CATEGORIES = [
  'Groceries',
  'Snacks',
  'Beverages',
  'Personal Care',
  'Cleaning',
  'Stationery',
  'Other',
  'Pulses',
  'Spices'
];

export const DEFAULT_LOCATIONS = ['Counter', 'Shelf A1', 'Shelf A2', 'Back Room', 'Other'];

// Tags have no defaults: they are the user's own labels.

const slug = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-');

/** Key of the device-local settings row that records that seeding has run. */
export const DEFAULTS_SEEDED_FLAG = 'classificationDefaultsSeeded';

/**
 * The default records, in a stable order: [{ type, classification }].
 * @returns {Array<{ type: 'unit'|'category'|'location', classification: { id: string, name: string, archived: false, isDefault: true } }>}
 */
export function buildDefaultClassifications() {
  const build = (type, names) =>
    names.map((name) => ({
      type,
      classification: { id: `default-${type}-${slug(name)}`, name, archived: false, isDefault: true }
    }));
  return [
    ...build('unit', DEFAULT_UNITS),
    ...build('category', DEFAULT_CATEGORIES),
    ...build('location', DEFAULT_LOCATIONS)
  ];
}
