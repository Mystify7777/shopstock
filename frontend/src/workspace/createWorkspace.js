// One owner's working set (#39 P2): their database and everything built on it.
//
// A workspace is created for exactly one owner and is thrown away when the signed-in account
// changes. Nothing built here can reach another owner's data, because the database is theirs
// alone. Device-level pieces (the session, authManager, apiClient) are passed in, not created:
// they belong to the device, not to the account.
//
//   createOwnerDatabase(ownerId)
//     -> repositories -> services
//     -> syncQueueLifecycle -> syncDrainer (owner-guarded, per-owner lock)
//     -> triggers (connectivity, mutation, sign-in) and the starting-lists seeder
//
// This replaces what main.jsx used to build once at load, in the same dependency order.

import { createOwnerDatabase } from '../data/db/ownerSchema.js';
import { createProductRepository } from '../data/repositories/productRepository.js';
import { createClassificationRepository } from '../data/repositories/classificationRepository.js';
import { createStockEventRepository } from '../data/repositories/stockEventRepository.js';
import { createProductService } from '../services/productService.js';
import { createStockEventService } from '../services/stockEventService.js';
import { createClassificationService } from '../services/classificationService.js';
import { createDefaultClassificationSeeder } from '../services/defaultClassificationSeeder.js';
import { createSyncQueueLifecycle } from '../data/sync/syncQueueLifecycle.js';
import { createSyncEntryExecutor } from '../data/sync/syncEntryExecutor.js';
import { createSyncDrainer } from '../data/sync/syncDrainer.js';
import { createWebLocksRunExclusive, createRequiredWebLocksRunExclusive } from '../data/sync/drainLock.js';
import { createSyncStatusObserver } from '../data/sync/syncStatusObserver.js';
import { registerConnectivitySyncTrigger } from '../data/sync/syncTriggers.js';
import { registerMutationSyncTrigger } from '../data/sync/syncMutationTrigger.js';
import { AUTH_STATUS } from '../auth/authManager.js';
import { isValidOwnerId } from '../auth/ownerIdentity.js';

// How long closing waits for a drain that is mid-request before closing the database anyway.
const CLOSE_DRAIN_WAIT_MS = 5000;

/**
 * @param {{
 *   ownerId: string,
 *   authManager: object,
 *   apiClient: object,
 *   locks?: { request: Function } | (() => { request: Function } | null | undefined),
 *   createDb?: (ownerId: string) => import('dexie').Dexie,
 * }} deps
 */
export function createWorkspace({
  ownerId,
  authManager,
  apiClient,
  // A LockManager, or a function that returns the current one. Asked at every drain, not once, so a
  // browser or context that gains Web Locks is picked up without recreating the workspace.
  locks = () => globalThis.navigator?.locks,
  createDb = createOwnerDatabase
}) {
  if (!isValidOwnerId(ownerId)) throw new TypeError('createWorkspace requires a valid ownerId.');
  if (!authManager || !apiClient) throw new TypeError('createWorkspace requires { authManager, apiClient }.');

  const db = createDb(ownerId);
  const productRepository = createProductRepository(db);
  const classificationRepository = createClassificationRepository(db);
  const stockEventRepository = createStockEventRepository(db);
  const productService = createProductService(productRepository, classificationRepository);
  const stockEventService = createStockEventService(stockEventRepository, productRepository);
  const classificationService = createClassificationService(classificationRepository, productService);
  const seeder = createDefaultClassificationSeeder(classificationRepository);

  let closed = false;

  // A queue may be sent only while THIS account is the one signed in, and never after close().
  // Checked by the drainer at the start of every drain and before every entry it claims.
  const isSignedInAsOwner = () =>
    !closed && authManager.getStatus() === AUTH_STATUS.AUTHENTICATED && authManager.getOwnerId() === ownerId;

  const getLocks = typeof locks === 'function' ? locks : () => locks;
  const hasWebLocks = () => typeof createWebLocksRunExclusive(getLocks() ?? null, ownerId) === 'function';

  const syncQueueLifecycle = createSyncQueueLifecycle(db);
  const syncEntryExecutor = createSyncEntryExecutor({ apiClient });
  const syncDrainer = createSyncDrainer({
    syncQueueLifecycle,
    syncEntryExecutor,
    isSignedIn: isSignedInAsOwner,
    // Every drain runs under this owner's Web Lock, one at a time across tabs, so entries cannot be
    // sent out of order. WITHOUT Web Locks nothing is drained (reason 'lockUnavailable'): no entry is
    // claimed, recovered or sent, and there is no same-tab fallback (contract #39 section G).
    runExclusive: createRequiredWebLocksRunExclusive(getLocks, ownerId)
  });
  const syncStatus = createSyncStatusObserver(db);

  const teardown = [];

  const drainQuietly = () =>
    syncDrainer.drain().catch((error) => console.error('Background sync failed unexpectedly.', error));

  /** Opens the database and starts the background work. Call once. */
  async function start() {
    if (closed) throw new Error('This workspace was closed.');
    await db.open();
    if (closed) return;

    // The starting lists are added once per owner, in the background. A failure leaves the flag
    // unset so the next start tries again. Their queue entries wait until this owner is signed in.
    void seeder.seedIfNeeded().catch((error) => console.error('Could not set up the starting lists.', error));

    teardown.push(registerConnectivitySyncTrigger({ syncDrainer }));
    teardown.push(registerMutationSyncTrigger({ db, syncDrainer }));
    // Drain when this owner becomes signed in (a restored session, or a sign-in), and once now if
    // they already are. Never for any other account: the guard refuses it.
    teardown.push(
      authManager.subscribe((status) => {
        if (status === AUTH_STATUS.AUTHENTICATED && isSignedInAsOwner()) void drainQuietly();
      })
    );
    if (isSignedInAsOwner()) void drainQuietly();
  }

  let databaseClosed = false;

  /**
   * Stops everything and closes the database. Safe to call again: if closing failed, the next call
   * retries what is left (the database), and it throws again if that still fails.
   */
  async function close() {
    closed = true; // from here the guard refuses every drain, so an in-flight one stops at its next claim
    let firstError = null;
    for (const undo of teardown.splice(0)) {
      try {
        undo();
      } catch (error) {
        firstError ??= error;
      }
    }
    if (!databaseClosed) {
      // A drain that is mid-request finishes that entry, then stops. Wait for it, but not forever.
      let timer;
      await Promise.race([
        syncDrainer.drain().catch(() => {}),
        new Promise((resolve) => {
          timer = setTimeout(resolve, CLOSE_DRAIN_WAIT_MS);
        })
      ]);
      clearTimeout(timer);
      try {
        db.close();
        databaseClosed = true;
      } catch (error) {
        firstError ??= error;
      }
    }
    if (firstError) throw firstError;
  }

  return {
    ownerId,
    db,
    /**
     * Whether Web Locks are available right now. When false, outbound sync (and the inbound pull) are
     * unavailable: changes stay saved on this device and wait. Never a same-tab-only mode.
     */
    get crossTabLocking() {
      return hasWebLocks();
    },
    services: {
      productService,
      stockEventService,
      classificationService,
      classificationRepository,
      syncDrainer,
      syncStatus
    },
    start,
    close
  };
}
