// #39 P2: the owner id lives in the same row as the refresh token, so it can never outlive it.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createDatabase } from '../data/db/schema.js';
import { createSessionStore } from './sessionStore.js';

describe('sessionStore owner id', () => {
  let db;
  let store;
  beforeEach(() => {
    db = createDatabase();
    store = createSessionStore(db);
  });
  afterEach(async () => {
    if (db.isOpen()) db.close();
    await db.delete();
  });

  it('is null when there is no session', async () => {
    expect(await store.getOwnerId()).toBeNull();
  });

  it('is stored and read with the token', async () => {
    await store.setRefreshToken('r-1', 'owner-a');
    expect(await store.getOwnerId()).toBe('owner-a');
    expect(await store.getRefreshToken()).toBe('r-1');
    expect((await db.session.get('current')).value).toEqual({ refreshToken: 'r-1', ownerId: 'owner-a' });
  });

  it('a token stored without an owner has none: the shape stays { refreshToken }', async () => {
    await store.setRefreshToken('r-1');
    expect(await store.getOwnerId()).toBeNull();
    expect((await db.session.get('current')).value).toEqual({ refreshToken: 'r-1' });
  });

  it('replacing the token with one that has no owner does not keep the old owner', async () => {
    await store.setRefreshToken('r-1', 'owner-a');
    await store.setRefreshToken('r-2');
    expect(await store.getOwnerId()).toBeNull();
  });

  it('replacing the token with another owner replaces the owner', async () => {
    await store.setRefreshToken('r-1', 'owner-a');
    await store.setRefreshToken('r-2', 'owner-b');
    expect(await store.getOwnerId()).toBe('owner-b');
  });

  it('clearing the token clears the owner with it', async () => {
    await store.setRefreshToken('r-1', 'owner-a');
    await store.clearRefreshToken();
    expect(await store.getOwnerId()).toBeNull();
    expect(await db.session.get('current')).toBeUndefined();
  });

  it('refuses an owner id that is not safe, and stores nothing', async () => {
    await expect(store.setRefreshToken('r-1', '../evil')).rejects.toThrow(TypeError);
    await expect(store.setRefreshToken('r-1', 7)).rejects.toThrow(TypeError);
    expect(await db.session.get('current')).toBeUndefined();
  });

  it('a stored owner that is not valid reads as none', async () => {
    await db.session.put({ key: 'current', value: { refreshToken: 'r-1', ownerId: '../evil' } });
    expect(await store.getOwnerId()).toBeNull();
  });

  it('a session row written before owner ids existed still reads as a session with no owner', async () => {
    await db.session.put({ key: 'current', value: { refreshToken: 'old' } });
    expect(await store.getRefreshToken()).toBe('old');
    expect(await store.getOwnerId()).toBeNull();
  });
});
