// The per-owner database (#39 P2): everything that belongs to ONE shop account.
//
// A device can be signed in to different accounts over its life. Each account gets its own
// IndexedDB database, so one account's products, stock events, classifications, photos and sync
// queue can never be read, edited or uploaded while another account is signed in. Nothing is
// copied between owners; "switching account" is opening a different database.
//
// What stays in the DEVICE database (schema.js, name `shopstock`): the `session` row (the
// refresh token and the owner it belongs to) and the legacy domain tables from before this
// change, which are never written again and never deleted by the app.
//
// Like schema.js, every change here is a NEW version block, never an edit to a shipped one.
// version(1) is the final shape of the device database's domain tables, so the same repositories
// work on either.

import Dexie from 'dexie';
import { isValidOwnerId } from '../../auth/ownerIdentity.js';

export const OWNER_DB_PREFIX = 'shopstock-owner-';

/** @param {string} ownerId @returns {string} @throws {TypeError} if ownerId is not a valid owner id */
export function ownerDatabaseName(ownerId) {
  if (!isValidOwnerId(ownerId)) {
    throw new TypeError('ownerDatabaseName() requires a valid owner id.');
  }
  return `${OWNER_DB_PREFIX}${ownerId}`;
}

/** @param {string} ownerId @returns {import('dexie').Dexie} an unopened database for this owner */
export function createOwnerDatabase(ownerId) {
  const db = new Dexie(ownerDatabaseName(ownerId));

  db.version(1).stores({
    products: 'id, name, categoryId, archived, updatedAt',
    stockEvents: 'id, productId, recordedAt, reversalOf',
    productChangeEvents: 'id, productId, timestamp',
    categories: 'id, archived',
    locations: 'id, archived',
    tags: 'id, archived',
    units: 'id, archived',
    photos: 'id',
    syncQueue: '++localId, entityType, entityId, status, createdAt',
    // Owner-scoped flags (e.g. that the starting lists were added for THIS account).
    settings: 'key'
  });

  return db;
}
