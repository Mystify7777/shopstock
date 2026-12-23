// #33A: a fresh install seeds 23 starting-list records at startup, each with a
// pending sync entry, BEFORE anyone has signed in. This pins what happens to
// those entries with no session: they stay durable and pending, NOTHING is sent
// (a signed-out request would end in every entry being marked permanently failed),
// and once the user signs in they all reach the server. The drainer is built the
// way main.jsx builds it, with isSignedIn from the auth manager.
// Real seeder, repositories, mutation trigger, drainer, executor and auth
// manager over fake-indexeddb; only `fetch` is faked, by a server that answers
// 401 to any request with no Authorization header, as the real backend does.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createDatabase } from '../db/schema.js';
import { createClassificationRepository } from '../repositories/classificationRepository.js';
import { createDefaultClassificationSeeder } from '../../services/defaultClassificationSeeder.js';
import { createSyncQueueLifecycle } from './syncQueueLifecycle.js';
import { createSyncEntryExecutor } from './syncEntryExecutor.js';
import { createSyncDrainer } from './syncDrainer.js';
import { createSessionStore } from '../../auth/sessionStore.js';
import { createAuthClient } from '../../auth/authClient.js';
import { createAuthManager, AUTH_STATUS } from '../../auth/authManager.js';
import { createApiClient } from '../../auth/apiClient.js';
import { registerMutationSyncTrigger } from './syncMutationTrigger.js';

const BASE_URL = 'https://api.example.com';
const TOTAL = 23;
const REFRESH_TOKEN = '0123456789abcdef'.repeat(4);

function compose(db, { gated = true } = {}) {
  const authManager = createAuthManager({ sessionStore: createSessionStore(db), authClient: createAuthClient(BASE_URL) });
  const apiClient = createApiClient({ authManager, baseUrl: BASE_URL });
  const syncDrainer = createSyncDrainer({ allowUnlocked: true,
    syncQueueLifecycle: createSyncQueueLifecycle(db),
    syncEntryExecutor: createSyncEntryExecutor({ apiClient }),
    ...(gated ? { isSignedIn: () => authManager.getStatus() === AUTH_STATUS.AUTHENTICATED } : {})
  });
  const off = registerMutationSyncTrigger({ db, syncDrainer, isOnline: () => true });
  return { authManager, syncDrainer, seeder: createDefaultClassificationSeeder(createClassificationRepository(db)), off };
}

function fakeServer() {
  const server = { requests: [], accepted: [] };
  global.fetch = vi.fn(async (url, init) => {
    const path = new URL(url).pathname;
    const authorization = init.headers?.Authorization ?? null;
    const reply = (status, body) => ({ ok: status < 400, status, json: () => Promise.resolve(body) });
    if (path === '/api/auth/login') return reply(200, { accessToken: 'access-1', refreshToken: REFRESH_TOKEN });
    server.requests.push({ method: init.method, path, authorization });
    if (!authorization) return reply(401, { error: { code: 'UNAUTHORIZED', message: 'Sign in.' } });
    server.accepted.push({ path, body: JSON.parse(init.body) });
    return reply(200, { ok: true });
  });
  return server;
}

// The test replaces global.fetch by assignment, which vi.restoreAllMocks() does not undo.
// Keep the real one and put it back, rather than deleting the property.
const originalFetch = globalThis.fetch;

const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

let db;
let app;
beforeEach(() => {
  db = createDatabase();
});
afterEach(async () => {
  app?.off();
  await settle(40);
  vi.restoreAllMocks();
  if (originalFetch) global.fetch = originalFetch;
  else delete global.fetch;
  if (db.isOpen()) db.close();
  await db.delete();
});

describe('seeding while signed out', () => {
  it('keeps all 23 entries durable and pending, sends nothing, and does not loop', async () => {
    const server = fakeServer();
    app = compose(db);
    expect(app.authManager.getStatus()).toBe(AUTH_STATUS.UNAUTHENTICATED);

    expect(await app.seeder.seedIfNeeded()).toEqual({ seeded: true, added: TOTAL, skipped: 0 });
    await settle();

    const rows = await db.syncQueue.toArray();
    expect(rows).toHaveLength(TOTAL);
    expect(rows.every((r) => r.status === 'pending' && r.attempts === 0 && r.lastError === null)).toBe(true);
    expect(server.requests).toHaveLength(0);

    // A reconnect while still signed out changes nothing either.
    expect(await app.syncDrainer.drain()).toEqual({ processed: 0, failed: 0, stopped: true, reason: 'signedOut' });
    await settle(200);
    expect(server.requests).toHaveLength(0);
    expect(await db.syncQueue.count()).toBe(TOTAL);
  });

  it('REGRESSION CONTROL: without the gate the same signed-out drain marks every entry failed', async () => {
    const server = fakeServer();
    app = compose(db, { gated: false });
    await app.seeder.seedIfNeeded();
    await app.syncDrainer.drain();
    const statuses = (await db.syncQueue.toArray()).map((r) => r.status);
    expect(statuses).toEqual(Array(TOTAL).fill('failed')); // what the gate prevents
    expect(server.requests.length).toBeGreaterThan(0);
  });

  it('after signing in, the same drain the login screen runs delivers all 23, in order, with credentials', async () => {
    const server = fakeServer();
    app = compose(db);
    await app.seeder.seedIfNeeded();
    await settle();
    const queuedOrder = (await db.syncQueue.orderBy('localId').toArray()).map((r) => r.entityId);

    await app.authManager.login('shopowner', 'secret'); // fake server answers with tokens
    expect(app.authManager.getStatus()).toBe(AUTH_STATUS.AUTHENTICATED);
    await app.syncDrainer.drain(); // what LoginPage does on success

    expect(await db.syncQueue.count()).toBe(0);
    expect(server.accepted).toHaveLength(TOTAL);
    expect(server.accepted.map((r) => r.path.split('/').pop())).toEqual(queuedOrder);
    // The server relies on this to insert defaults without overwriting existing records.
    expect(server.accepted.every((r) => r.body.seed === true)).toBe(true);
    expect(new Set(server.accepted.map((r) => r.path.split('/')[2]))).toEqual(new Set(['units', 'categories', 'locations']));
    expect(server.accepted.find((r) => r.path.endsWith('/default-category-spices')).body).toMatchObject({ name: 'Spices', isDefault: true });
  });
});

describe('test hygiene', () => {
  it('leaves the global fetch as it found it', () => {
    expect(globalThis.fetch).toBe(originalFetch);
  });
});
