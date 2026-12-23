// #39 P2: A -> sign out -> B -> sign out -> A, on real per-owner databases, real repositories and
// services, and the real workspace manager. Only the session and the HTTP layer are stand-ins.
//
// What must hold: an account never sees another account's data, never has its queue sent under
// another account's session, and finds its own pending AND failed changes exactly as it left them.

import { describe, it, expect, afterEach, vi } from 'vitest';
import Dexie from 'dexie';
import { createWorkspace } from './createWorkspace.js';
import { createWorkspaceManager, WORKSPACE_PHASE } from './workspaceManager.js';
import { ownerDatabaseName, createOwnerDatabase } from '../data/db/ownerSchema.js';
import { createFakeSession, createFakeApiClient } from '../../tests/helpers/fakeSession.js';
import { createFakeLocks } from '../../tests/helpers/fakeLocks.js';

const A = 'owner-a';
const B = 'owner-b';

const managers = [];
afterEach(async () => {
  for (const m of managers.splice(0)) {
    const ws = m.getState().workspace;
    if (ws) await ws.close();
  }
  for (const id of [A, B]) await Dexie.delete(ownerDatabaseName(id));
  vi.restoreAllMocks();
});

function device() {
  const locks = createFakeLocks(); // the browser's lock manager, shared by everything on this device
  const session = createFakeSession();
  const apiClient = createFakeApiClient(session);
  const newManager = () => {
    const m = createWorkspaceManager({
      authManager: session.authManager,
      sessionStore: session.sessionStore,
      createWorkspace: (ownerId) => createWorkspace({ ownerId, authManager: session.authManager, apiClient, locks }),
    });
    managers.push(m);
    return m;
  };
  return { session, apiClient, newManager };
}
const services = (m) => m.getState().workspace.services;
const db = (m) => m.getState().workspace.db;
const seeded = (m) => vi.waitFor(async () => expect(await db(m).categories.count()).toBeGreaterThan(0));
const queue = async (m) => (await db(m).syncQueue.orderBy('localId').toArray()).map((e) => ({ id: e.entityId, type: e.entityType, status: e.status }));

describe('owner isolation across sign-outs', () => {
  it('A -> B -> A: nothing crosses, and A gets back exactly what it left', async () => {
    const { session, apiClient, newManager } = device();
    const manager = newManager();

    // --- A works offline: a product whose changes wait in the queue, one of them failed.
    session.signIn(A);
    await manager.sync();
    await seeded(manager);
    await vi.waitFor(async () => expect((await queue(manager)).filter((e) => e.status === 'pending')).toEqual([])); // the starting lists are all sent
    session.goOffline(); // limited: A's data stays open, nothing can be sent
    await manager.sync();
    expect(manager.getState()).toMatchObject({ phase: WORKSPACE_PHASE.READY, ownerId: A });
    apiClient.requests.length = 0;

    const { product: aProduct } = await services(manager).productService.createProduct({ name: 'A widget' });
    const failing = await db(manager).syncQueue.where('entityId').equals(aProduct.id).first();
    await db(manager).syncQueue.update(failing.localId, { status: 'failed', lastError: { message: 'rejected' } });
    const { product: aSecond } = await services(manager).productService.createProduct({ name: 'A second' });
    const aQueueBefore = await queue(manager);
    expect(aQueueBefore).toEqual([
      { id: aProduct.id, type: 'product', status: 'failed' },
      { id: aSecond.id, type: 'product', status: 'pending' },
    ]);
    session.signOut();
    await manager.sync();
    expect(manager.getState().phase).toBe(WORKSPACE_PHASE.IDLE);
    expect(apiClient.requests).toEqual([]);

    // --- B signs in on the same device: an empty shop, its own queue, sent as B.
    session.signIn(B);
    await manager.sync();
    await seeded(manager);
    expect(await services(manager).productService.listProducts()).toEqual([]);
    expect((await queue(manager)).some((e) => e.id === aProduct.id)).toBe(false);
    const { product: bProduct } = await services(manager).productService.createProduct({ name: 'B gadget' });
    await vi.waitFor(async () => expect((await queue(manager)).filter((e) => e.status === 'pending')).toEqual([]));
    expect(apiClient.requests.length).toBeGreaterThan(0);
    expect(new Set(apiClient.requests.map((r) => r.sentAs))).toEqual(new Set([B]));
    expect(apiClient.requests.some((r) => r.path.includes(aProduct.id))).toBe(false);
    expect(apiClient.requests.some((r) => r.path.includes(bProduct.id))).toBe(true);
    session.signOut();
    await manager.sync();
    apiClient.requests.length = 0;

    // --- A signs back in: its data, its pending entries and its failed entry are as it left them.
    session.signIn(A);
    await manager.sync();
    const products = await services(manager).productService.listProducts();
    expect(products.map((p) => p.id).sort()).toEqual([aProduct.id, aSecond.id].sort());
    await vi.waitFor(async () => {
      const q = await queue(manager);
      expect(q.filter((e) => e.status === 'pending')).toEqual([]);
    });
    // everything that was pending was sent, as A, and only A's things; the failed entry was not retried
    expect(new Set(apiClient.requests.map((r) => r.sentAs))).toEqual(new Set([A]));
    expect(apiClient.requests.some((r) => r.path.includes(bProduct.id))).toBe(false);
    expect(apiClient.requests.some((r) => r.path.includes(aSecond.id))).toBe(true); // the pending one went out
    expect(apiClient.requests.some((r) => r.path.includes(aProduct.id))).toBe(false); // the failed one was not retried
    expect(await queue(manager)).toEqual([{ id: aProduct.id, type: 'product', status: 'failed' }]);
  });

  it('an offline start opens the stored owner\'s data, and nothing is sent', async () => {
    const { session, apiClient, newManager } = device();
    const first = newManager();
    session.signIn(A);
    await first.sync();
    await seeded(first);
    const { product } = await services(first).productService.createProduct({ name: 'Persisted' });
    await vi.waitFor(async () => expect((await queue(first)).filter((e) => e.status === 'pending')).toEqual([]));
    await first.getState().workspace.close();

    // the browser restarts with no network: a stored session, nobody signed in
    session.goOffline();
    apiClient.requests.length = 0;
    const restarted = newManager();
    await restarted.sync();
    expect(restarted.getState()).toMatchObject({ phase: WORKSPACE_PHASE.READY, ownerId: A });
    expect((await services(restarted).productService.listProducts()).map((p) => p.id)).toEqual([product.id]);
    await db(restarted).syncQueue.add({
      entityType: 'category', operation: 'upsert', entityId: 'cat-x', clientId: 'c',
      payload: { id: 'cat-x', name: 'X' }, attempts: 0, status: 'pending', createdAt: 'x', lastError: null,
    });
    expect(await services(restarted).syncDrainer.drain()).toMatchObject({ stopped: true, reason: 'signedOut' });
    expect(apiClient.requests).toEqual([]);
  });

  it('while A is shown offline, B signing in swaps the workspace, and A\'s queue is not sent as B', async () => {
    const { session, apiClient, newManager } = device();
    const manager = newManager();
    session.signIn(A);
    await manager.sync();
    await seeded(manager);
    await vi.waitFor(async () => expect((await queue(manager)).filter((e) => e.status === 'pending')).toEqual([]));
    session.goOffline();
    await manager.sync();
    await services(manager).productService.createProduct({ name: 'A pending' });
    const aPending = (await queue(manager)).filter((e) => e.status === 'pending');
    expect(aPending.length).toBeGreaterThan(0);
    apiClient.requests.length = 0;

    session.signIn(B); // the login overlay inside the limited session signs in as someone else
    await manager.sync();
    expect(manager.getState()).toMatchObject({ phase: WORKSPACE_PHASE.READY, ownerId: B });
    await seeded(manager);
    await vi.waitFor(async () => expect((await queue(manager)).filter((e) => e.status === 'pending')).toEqual([]));
    expect(apiClient.requests.every((r) => r.sentAs === B)).toBe(true);
    expect(apiClient.requests.some((r) => aPending.some((e) => r.path.includes(e.id) && e.type === 'product'))).toBe(false);
    // and A's entries are still there, untouched, in A's own database
    const aDb = createOwnerDatabase(A);
    await aDb.open();
    expect((await aDb.syncQueue.toArray()).filter((e) => e.status === 'pending').map((e) => e.entityId).sort())
      .toEqual(aPending.map((e) => e.id).sort());
    aDb.close();
  });
});
