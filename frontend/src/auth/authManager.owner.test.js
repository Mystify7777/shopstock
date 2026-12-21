// #39 P2: authManager records which account a session belongs to, from the access token.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createDatabase } from '../data/db/schema.js';
import { createSessionStore } from './sessionStore.js';
import { createAuthManager, AUTH_STATUS } from './authManager.js';
import { tokenFor } from '../../tests/helpers/fakeJwt.js';

describe('authManager owner id (real session store)', () => {
  let db;
  let sessionStore;
  let authClient;
  let manager;

  beforeEach(async () => {
    db = createDatabase();
    sessionStore = createSessionStore(db);
    authClient = { login: vi.fn(), refresh: vi.fn(), logout: vi.fn(async () => {}), changePassword: vi.fn() };
    manager = createAuthManager({ sessionStore, authClient });
    return async () => {
      if (db.isOpen()) db.close();
      await db.delete();
    };
  });

  it('has no owner before anyone signs in', () => {
    expect(manager.getOwnerId()).toBeNull();
  });

  it('login: the owner is the token\'s sub, in memory and stored with the refresh token', async () => {
    authClient.login.mockResolvedValue({ accessToken: tokenFor('owner-a'), refreshToken: 'r-1' });
    await manager.login('u', 'p');
    expect(manager.getStatus()).toBe(AUTH_STATUS.AUTHENTICATED);
    expect(manager.getOwnerId()).toBe('owner-a');
    expect(await sessionStore.getOwnerId()).toBe('owner-a');
  });

  it('a refresh rotates the stored owner along with the token', async () => {
    authClient.login.mockResolvedValue({ accessToken: tokenFor('owner-a'), refreshToken: 'r-1' });
    await manager.login('u', 'p');
    authClient.refresh.mockResolvedValue({ accessToken: tokenFor('owner-b'), refreshToken: 'r-2' });
    await manager.refresh();
    expect(manager.getOwnerId()).toBe('owner-b');
    expect(await sessionStore.getOwnerId()).toBe('owner-b');
    expect(await sessionStore.getRefreshToken()).toBe('r-2');
  });

  it('logout clears the in-memory owner and the stored one', async () => {
    authClient.login.mockResolvedValue({ accessToken: tokenFor('owner-a'), refreshToken: 'r-1' });
    await manager.login('u', 'p');
    await manager.logout();
    expect(manager.getOwnerId()).toBeNull();
    expect(await sessionStore.getOwnerId()).toBeNull();
    expect(await sessionStore.getRefreshToken()).toBeNull();
  });

  it('a rejected refresh token clears the stored owner with it', async () => {
    authClient.login.mockResolvedValue({ accessToken: tokenFor('owner-a'), refreshToken: 'r-1' });
    await manager.login('u', 'p');
    const err = Object.assign(new Error('no'), { name: 'AuthApiError', code: 'UNAUTHORIZED', status: 401 });
    authClient.refresh.mockRejectedValue(err);
    await expect(manager.refresh()).rejects.toBe(err);
    expect(await sessionStore.getOwnerId()).toBeNull();
    expect(manager.getOwnerId()).toBeNull();
  });

  it('a network failure during refresh keeps the stored owner (an offline start still knows whose data to open)', async () => {
    authClient.login.mockResolvedValue({ accessToken: tokenFor('owner-a'), refreshToken: 'r-1' });
    await manager.login('u', 'p');
    const fresh = createAuthManager({ sessionStore, authClient }); // a new page load: nothing in memory
    authClient.refresh.mockRejectedValue(Object.assign(new Error('offline'), { name: 'AuthNetworkError' }));
    await expect(fresh.restoreSession()).rejects.toMatchObject({ name: 'AuthNetworkError' });
    expect(fresh.getStatus()).toBe(AUTH_STATUS.UNAUTHENTICATED);
    expect(fresh.getOwnerId()).toBeNull(); // not signed in: no owner from memory...
    expect(await sessionStore.getOwnerId()).toBe('owner-a'); // ...but the stored one remains for choosing a database
  });

  it('a token that carries no owner signs in, but stores and reports none', async () => {
    authClient.login.mockResolvedValue({ accessToken: 'opaque-token', refreshToken: 'r-1' });
    await manager.login('u', 'p');
    expect(manager.getStatus()).toBe(AUTH_STATUS.AUTHENTICATED);
    expect(manager.getOwnerId()).toBeNull();
    expect(await sessionStore.getOwnerId()).toBeNull();
  });
});
