import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App.jsx';
import { createDatabase } from './data/db/schema.js';
import { createSessionStore } from './auth/sessionStore.js';
import { createAuthClient } from './auth/authClient.js';
import { createAuthManager } from './auth/authManager.js';
import { createApiClient } from './auth/apiClient.js';
import { createWorkspace } from './workspace/createWorkspace.js';
import { createWorkspaceManager } from './workspace/workspaceManager.js';
import AppErrorBoundary from './components/AppErrorBoundary.jsx';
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

// Composition root, in two layers (#39 P2).
//
// DEVICE layer, built once here, belongs to the browser and not to any account:
//
//   createDatabase()            the device database: the session row, and the legacy tables
//     -> createSessionStore(db)    from before per-owner databases (never written again)
//       -> createAuthClient(baseUrl)
//         -> createAuthManager({ sessionStore, authClient })
//           -> createApiClient({ authManager, baseUrl })
//
// ACCOUNT layer, built by workspace/createWorkspace.js for ONE owner at a time and replaced when
// the signed-in account changes: that owner's own database, repositories, services, sync queue,
// drainer and triggers. WorkspaceGate (inside AuthGate) opens it and layers its services over
// the device services below, so no component, page or service constructs its own database,
// repository or auth instance, and none can reach another account's data.
//
// Dependency direction for the auth chain (locked, Phase 6B2): apiClient depends on authManager;
// authManager depends on sessionStore and authClient. Never the reverse. The sync chain never
// imports authManager/authClient/sessionStore directly: apiClient is its only bridge to
// authentication, and the owner guard reaches it as an injected function. See
// docs/ARCHITECTURE.md's Authentication and Account isolation sections.

const API_BASE_URL = normalizeApiBaseUrl(import.meta.env.VITE_API_BASE_URL);

const db = createDatabase();
const sessionStore = createSessionStore(db);
const authClient = createAuthClient(API_BASE_URL);
const authManager = createAuthManager({ sessionStore, authClient });
const apiClient = createApiClient({ authManager, baseUrl: API_BASE_URL });

const workspaceManager = createWorkspaceManager({
  authManager,
  sessionStore,
  createWorkspace: (ownerId) => createWorkspace({ ownerId, authManager, apiClient })
});
// Follow the session from now on, and open the stored owner's workspace without waiting for the
// UI. Opening one never signs anyone in: the workspace's own guards need an authenticated session
// for that same owner before anything is sent.
workspaceManager.watch();
void workspaceManager.sync();

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    {/* Outermost: if the providers or the router themselves throw, the
        fallback still renders. */}
    <AppErrorBoundary>
      <AppProvider services={{ authManager, apiClient, workspaceManager }}>
        <App />
      </AppProvider>
    </AppErrorBoundary>
  </React.StrictMode>
);
