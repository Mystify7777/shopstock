// Dexie version(3): which already-queued classification uploads are marked as default seeds.
// The one rule that matters: a user's edit must not become a seed upload.

import { describe, it, expect, afterEach } from 'vitest';
import Dexie from 'dexie';
import { createDatabase, DB_NAME } from '../../../src/data/db/schema.js';
import {
  buildDefaultClassifications,
  DEFAULTS_SEEDED_FLAG
} from '../../../src/domain/classification/defaultClassifications.js';

const SEEDED_AT = '2026-12-01T10:00:00.500Z';
const BEFORE = '2026-12-01T10:00:00.000Z';
const AFTER = '2026-12-02T09:00:00.000Z';

const KG = buildDefaultClassifications().find((r) => r.classification.name === 'Kg').classification;
const entry = (payload = KG, createdAt = BEFORE, entityType = 'unit') => ({
  entityType, entityId: payload.id, operation: 'upsert', status: 'pending', createdAt, payload: { ...payload }
});

let db;
afterEach(async () => {
  if (db?.isOpen()) db.close();
  await new Dexie(DB_NAME).delete();
});

/** Build a version(2) database holding `entries`, upgrade it, and return the queued payloads. */
async function upgrade(entries, flag = { key: DEFAULTS_SEEDED_FLAG, value: true, updatedAt: SEEDED_AT }) {
  const old = new Dexie(DB_NAME);
  old.version(1).stores({
    products: 'id, name, categoryId, archived, updatedAt',
    stockEvents: 'id, productId, recordedAt, reversalOf',
    productChangeEvents: 'id, productId, timestamp',
    categories: 'id, archived', locations: 'id, archived', tags: 'id, archived', units: 'id, archived',
    photos: 'id', syncQueue: '++localId, entityType, entityId, status, createdAt', session: 'key'
  });
  old.version(2).stores({ settings: 'key' });
  await old.open();
  for (const e of entries) await old.syncQueue.add(e);
  if (flag) await old.settings.put(flag);
  old.close();

  db = createDatabase();
  await db.open();
  return (await db.syncQueue.orderBy('localId').toArray()).map((e) => e.payload);
}
const flags = (payloads) => payloads.map((p) => p.seed === true);

describe('legacy seed entries', () => {
  it('flags an untouched queued seed, for every shipped default', async () => {
    const all = buildDefaultClassifications().map((r) => entry(r.classification, BEFORE, r.type));
    expect(flags(await upgrade(all))).toEqual(all.map(() => true));
  });

  it('flags the seed but not a later rename, archive, or restore of the default', async () => {
    const payloads = await upgrade([
      entry(),
      entry({ ...KG, name: 'Kilo' }, AFTER),
      entry({ ...KG, archived: true }, AFTER),
      entry(KG, AFTER)
    ]);
    expect(flags(payloads)).toEqual([true, false, false, false]);
  });

  it.each([
    ['a lone rename', entry({ ...KG, name: 'Kilo' }, AFTER)],
    ['a lone rename stamped before seeding (clock moved back)', entry({ ...KG, name: 'Kilo' }, BEFORE)],
    ['a lone archive stamped before seeding', entry({ ...KG, archived: true }, BEFORE)],
    ['the exact default saved after seeding', entry(KG, AFTER)],
    ['a user record with a random id and a default name', entry({ id: 'u-1', name: 'Kg', archived: false, isDefault: false })],
    ['a user record whose id merely starts with default-', entry({ id: 'default-unit-mine', name: 'Kg', archived: false, isDefault: true })],
    ['a user-made record holding a shipped id', entry({ ...KG, isDefault: false })],
    ['a shipped id queued under another type', entry(KG, BEFORE, 'tag')],
    ['a missing createdAt', { ...entry(), createdAt: undefined }],
    ['a malformed createdAt', entry(KG, 'yesterday')]
  ])('does not flag %s', async (_label, queued) => {
    expect(flags(await upgrade([queued]))).toEqual([false]);
  });

  it.each([
    ['no seeded flag', null],
    ['a flag without updatedAt', { key: DEFAULTS_SEEDED_FLAG, value: true }],
    ['a malformed updatedAt', { key: DEFAULTS_SEEDED_FLAG, value: true, updatedAt: 'soon' }]
  ])('flags nothing with %s', async (_label, flag) => {
    expect(flags(await upgrade([entry()], flag))).toEqual([false]);
  });

  // Documented limit, pinned so it cannot change unnoticed: classification records carry no
  // timestamps, so this edit is indistinguishable from the original seed.
  it('KNOWN RESIDUAL: the exact default restored with the clock moved back, seed already sent', async () => {
    expect(flags(await upgrade([entry(KG, BEFORE)]))).toEqual([true]);
  });
});
