import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App.jsx';
import { createDatabase } from './data/db/schema.js';
import { createProductRepository } from './data/repositories/productRepository.js';
import { createClassificationRepository } from './data/repositories/classificationRepository.js';
import { createStockEventRepository } from './data/repositories/stockEventRepository.js';
import { createProductService } from './services/productService.js';
import { createStockEventService } from './services/stockEventService.js';
import { createDefaultClassificationSeeder } from './services/defaultClassificationSeeder.js';
import { createClassificationService } from './services/classificationService.js';
import { createSessionStore } from './auth/sessionStore.js';
import { createAuthClient } from './auth/authClient.js';
import { createAuthManager, AUTH_STATUS } from './auth/authManager.js';
import { createApiClient } from './auth/apiClient.js';
import { createSyncQueueLifecycle } from './data/sync/syncQueueLifecycle.js';
import { createSyncEntryExecutor } from './data/sync/syncEntryExecutor.js';
import { createSyncDrainer } from './data/sync/syncDrainer.js';
import { createWebLocksRunExclusive } from './data/sync/drainLock.js';
import { createSyncStatusObserver } from './data/sync/syncStatusObserver.js';
import AppErrorBoundary from './components/AppErrorBoundary.jsx';
import { triggerStartupSync, registerConnectivitySyncTrigger } from './data/sync/syncTriggers.js';
import { registerMutationSyncTrigger } from './data/sync/syncMutationTrigger.js';
import { AppProvider } from './contexts/AppContext.jsx';
import { normalizeApiBaseUrl } from './config/apiBaseUrl.js';
import './styles/tokens.css';
import './styles/base.css';
import './styles/shell.css';
import './styles/dashboard.css';
import './styles/classifications.css';
import './styles/products.css';
import './styles/product-detail.css';
import './styles/product-form.css';

// Composition root: this is the one place application dependencies are
// constructed and wired together. Everything below this point receives
// already-built services via AppContext -- no component, page, or service
// constructs its own database, repository, or auth instance.
//
//   createDatabase()
//     -> createProductRepository(db)
//     -> createClassificationRepository(db)
//       -> createProductService(productRepository, classificationRepository)
//     -> createStockEventRepository(db)
//       -> createStockEventService(stockEventRepository, productRepository)
//     -> createSessionStore(db)
//       -> createAuthClient(baseUrl)
//         -> createAuthManager({ sessionStore, authClient })
//           -> createApiClient({ authManager, baseUrl })
//             -> createSyncQueueLifecycle(db)
//               -> createSyncEntryExecutor({ apiClient })
//                 -> createSyncDrainer({ syncQueueLifecycle, syncEntryExecutor, isSignedIn })
//                   -> React application (via AppProvider)
//
// Dependency direction for the auth chain specifically (locked, Phase
// 6B2): apiClient depends on authManager; authManager depends on
// sessionStore and authClient. Never the reverse -- sessionStore and
// authClient know nothing about authManager, and authManager knows
// nothing about apiClient. See docs/ARCHITECTURE.md's Authentication
// section for the full contract this wiring implements.
//
// Dependency direction for the sync chain (locked, Phase 6C): syncDrainer
// depends on syncQueueLifecycle and syncEntryExecutor; syncEntryExecutor
// depends on apiClient (for HTTP) and createSyncRequest (for wire
// serialization). The sync chain never imports authManager/authClient/
// sessionStore directly -- apiClient is the sole bridge to authentication,
// confirmed by import inspection during Phase 6D-0's investigation.
//
// syncDrainer is exposed through AppContext for future UI consumers
// (Phase 6D-4+), but application-level triggers (startup/connectivity,
// Phase 6D-2/6D-3) are wired directly here, NOT routed through React
// context -- infrastructure calling infrastructure through the component
// tree would be an unnecessary indirection (locked during Phase 6D-0's
// review: triggers connect directly to authManager/syncDrainer).

const API_BASE_URL = normalizeApiBaseUrl(import.meta.env.VITE_API_BASE_URL);

const db = createDatabase();
const productRepository = createProductRepository(db);
const classificationRepository = createClassificationRepository(db);
const stockEventRepository = createStockEventRepository(db);
const productService = createProductService(productRepository, classificationRepository);
const stockEventService = createStockEventService(stockEventRepository, productRepository);
const classificationService = createClassificationService(classificationRepository, productService);

// #33A: the starting lists (units, categories, locations) are added once, in the
// background, and never again (a flag in the settings table). Not awaited: the
// first screen must not wait on it, and a failure leaves the flag unset so the
// next start tries again. Its queue entries wait while signed out and drain once
// signed in (the drainer refuses to run without a session).
void createDefaultClassificationSeeder(classificationRepository)
  .seedIfNeeded()
  .catch((error) => console.error('Could not set up the starting lists.', error));

const sessionStore = createSessionStore(db);
const authClient = createAuthClient(API_BASE_URL);
const authManager = createAuthManager({ sessionStore, authClient });
const apiClient = createApiClient({ authManager, baseUrl: API_BASE_URL });

const syncQueueLifecycle = createSyncQueueLifecycle(db);
const syncEntryExecutor = createSyncEntryExecutor({ apiClient });
// Every drain (startup, login, reconnect, after a mutation) is refused while
// signed out, so entries queued before the first sign-in (the starting lists)
// wait instead of being marked permanently failed. See syncDrainer.js.
const syncDrainer = createSyncDrainer({
  syncQueueLifecycle,
  syncEntryExecutor,
  isSignedIn: () => authManager.getStatus() === AUTH_STATUS.AUTHENTICATED,
  // One drain at a time across tabs, so entries cannot be sent out of order.
  runExclusive: createWebLocksRunExclusive()
});
// Phase 7G: read-only view of the queue for the sync status indicator. It
// observes only -- it never drains, retries or changes queue rows.
const syncStatus = createSyncStatusObserver(db);

// Phase 6D-2 — authenticated startup trigger: attempts session
// restoration, and drains ONLY if that restoration actually establishes
// an authenticated session (never merely because restoreSession()
// resolved -- see syncTriggers.js's own contract for the full
// reasoning). Fire-and-forget at the composition root: this must not
// block the initial React render.
void triggerStartupSync({ authManager, syncDrainer });

// Phase 6D-3 — connectivity-restoration trigger: calls drain() directly
// on every 'online' event, with no auth-readiness gating (see
// syncTriggers.js for why that's safe -- apiClient's existing
// 401-recovery path already handles an unauthenticated drain attempt
// correctly).
registerConnectivitySyncTrigger({ syncDrainer });

// Issue #41 — mutation trigger: drains promptly once a local mutation has
// been durably committed to the sync queue (and, while the browser reports
// offline, leaves it queued for the 'online' trigger above). Without it a
// signed-in, online user's changes waited for the next reload. See
// syncMutationTrigger.js.
registerMutationSyncTrigger({ db, syncDrainer });

// Phase 6D-4 (login-triggered sync) is deferred -- no login UI exists
// yet to attach it to. See syncTriggers.js's header comment for the
// documented seam: a future login flow's success path should call
// syncDrainer.drain() directly, exactly as the startup trigger above
// does after a successful restoration.

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    {/* Outermost: if the providers or the router themselves throw, the
        fallback still renders. */}
    <AppErrorBoundary>
      <AppProvider
        services={{
          productService,
          stockEventService,
          classificationService,
          classificationRepository,
          authManager,
          apiClient,
          syncDrainer,
          syncStatus,
        }}
      >
        <App />
      </AppProvider>
    </AppErrorBoundary>
  </React.StrictMode>
);
