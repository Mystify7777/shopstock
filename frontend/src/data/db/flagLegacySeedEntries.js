// Dexie version(3) upgrade (#39 slice 2). Default classifications queued before the `seed`
// flag existed would still overwrite renamed or archived records on the server. Classification
// records carry no timestamps, so an entry is flagged only if ALL of these hold:
//   1. its id is exactly a shipped default id, for the same type;
//   2. its payload is exactly the shipped definition;
//   3. it is the earliest queued entry for that record;
//   4. its createdAt and the seeded flag's updatedAt both parse, and createdAt <= updatedAt.
// A rename or archive fails (2). Known residual: the exact default restored by a later edit,
// after the seed entry was already sent, on a device whose clock was moved back.

import {
  buildDefaultClassifications,
  DEFAULTS_SEEDED_FLAG
} from '../../domain/classification/defaultClassifications.js';

const parse = (value) => (typeof value === 'string' ? Date.parse(value) : NaN);

function matches(payload, definition) {
  const keys = Object.keys(definition);
  return (
    payload != null &&
    Object.keys(payload).length === keys.length &&
    keys.every((key) => payload[key] === definition[key])
  );
}

export async function flagLegacySeedEntries(tx) {
  const flag = await tx.table('settings').get(DEFAULTS_SEEDED_FLAG);
  const seededAt = parse(flag?.updatedAt);
  if (flag?.value !== true || Number.isNaN(seededAt)) return;

  const queue = tx.table('syncQueue');
  const entries = await queue.orderBy('localId').toArray();

  for (const { type, classification } of buildDefaultClassifications()) {
    const first = entries.find((e) => e.entityType === type && e.entityId === classification.id);
    if (!first || !matches(first.payload, classification)) continue;
    if (!(parse(first.createdAt) <= seededAt)) continue; // NaN is never <=
    await queue.update(first.localId, { payload: { ...first.payload, seed: true } });
  }
}
