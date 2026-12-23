import { describe, it, expect, afterEach } from 'vitest';
import { createDatabase } from './schema.js';
import { createOwnerDatabase, ownerDatabaseName, OWNER_DB_PREFIX } from './ownerSchema.js';

const open = [];
const track = (db) => (open.push(db), db);
afterEach(async () => {
  for (const db of open.splice(0)) {
    if (db.isOpen()) db.close();
    await db.delete();
  }
});

const DOMAIN_TABLES = ['products', 'stockEvents', 'productChangeEvents', 'categories', 'locations', 'tags', 'units', 'photos', 'syncQueue', 'settings'];
const shape = (db, name) => {
  const t = db.table(name);
  return { primKey: t.schema.primKey.src, indexes: t.schema.indexes.map((i) => i.src).sort() };
};

describe('ownerDatabaseName', () => {
  it('is a prefix plus the owner id, one database per owner', () => {
    expect(ownerDatabaseName('abc')).toBe(`${OWNER_DB_PREFIX}abc`);
    expect(ownerDatabaseName('abc')).not.toBe(ownerDatabaseName('abd'));
  });
  it('is never the device database\'s name', () => {
    expect(ownerDatabaseName('shopstock')).not.toBe('shopstock');
  });
  it('refuses an id that is not a valid owner id', () => {
    for (const bad of ['', 'a/b', '../x', 'a b', null, undefined, 5]) {
      expect(() => ownerDatabaseName(bad), String(bad)).toThrow(TypeError);
    }
  });
});

describe('createOwnerDatabase', () => {
  it('has the same domain tables, keys and indexes as the device database, so the same repositories work on either', () => {
    const device = track(createDatabase());
    const owner = track(createOwnerDatabase('owner-a'));
    for (const name of DOMAIN_TABLES) expect(shape(owner, name), name).toEqual(shape(device, name));
  });

  it('has no session table: credentials stay in the device database', () => {
    const owner = track(createOwnerDatabase('owner-a'));
    expect(owner.tables.map((t) => t.name).sort()).toEqual([...DOMAIN_TABLES].sort());
  });

  it('two owners have separate data', async () => {
    const a = track(createOwnerDatabase('owner-a'));
    const b = track(createOwnerDatabase('owner-b'));
    await a.open();
    await b.open();
    await a.products.put({ id: 'p1', name: 'Parle-G' });
    await a.syncQueue.add({ entityType: 'product', entityId: 'p1', status: 'pending', createdAt: 'x' });
    expect(await b.products.count()).toBe(0);
    expect(await b.syncQueue.count()).toBe(0);
    expect(await a.products.count()).toBe(1);
  });

  it('reopening an owner\'s database finds their data', async () => {
    const first = track(createOwnerDatabase('owner-a'));
    await first.open();
    await first.units.put({ id: 'u1', name: 'Kg', archived: false });
    first.close();
    const again = track(createOwnerDatabase('owner-a'));
    expect(await again.units.get('u1')).toMatchObject({ name: 'Kg' });
  });

  it('is separate from the device database', async () => {
    const device = track(createDatabase());
    const owner = track(createOwnerDatabase('owner-a'));
    await device.products.put({ id: 'legacy', name: 'Old' });
    expect(await owner.products.count()).toBe(0);
  });

  it('refuses a bad owner id before opening anything', () => {
    expect(() => createOwnerDatabase('../x')).toThrow(TypeError);
  });
});
