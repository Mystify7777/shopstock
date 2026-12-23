import { useCallback, useEffect, useState } from 'react';
import { AppProvider, useAppContext } from '../contexts/AppContext.jsx';
import { WORKSPACE_PHASE, OWNER_UNKNOWN_REASON, FAILURE_REASON } from '../workspace/workspaceManager.js';

// Opens the signed-in account's shop data and hands the rest of the app the services built on it
// (#39 P2). It sits inside AuthGate, so it only renders while a session is signed in or can be
// resumed offline, and it follows the session: when the account changes, the previous account's
// workspace is closed and the screens below are REMOUNTED (keyed by owner) on the new one, so no
// screen state, and no service, outlives the account it was built for.
//
// Everything below this gate reads the domain services from context exactly as before; they are
// the workspace's, layered over the device-level services (authManager, apiClient).

export default function WorkspaceGate({ children }) {
  const parent = useAppContext();
  const manager = parent.workspaceManager;
  const [state, setState] = useState(() => manager.getState());

  useEffect(() => {
    const unsubscribe = manager.subscribe(setState);
    setState(manager.getState());
    void manager.sync();
    return unsubscribe;
  }, [manager]);

  const retry = useCallback(async () => {
    // A stored session without an owner needs one online refresh to learn it.
    try {
      await parent.authManager.restoreSession();
    } catch {
      // still offline or rejected: sync() below reports the state as it is
    }
    await manager.sync();
  }, [manager, parent.authManager]);

  if (state.phase === WORKSPACE_PHASE.READY && state.workspace) {
    return (
      <AppProvider key={state.ownerId} services={{ ...parent, ...state.workspace.services }}>
        {children}
      </AppProvider>
    );
  }

  if (state.phase === WORKSPACE_PHASE.OWNER_UNKNOWN) {
    const message =
      state.reason === OWNER_UNKNOWN_REASON.TOKEN_WITHOUT_OWNER
        ? "This sign-in doesn't say which shop it belongs to. Sign out and sign in again."
        : 'Connect to the internet once to finish updating ShopStock. Your shop data is safe on this device.';
    return (
      <div className="auth-screen">
        <p role="status" className="notice notice--neutral">
          {message}
        </p>
        <button type="button" className="quiet-action touch-link" onClick={retry}>
          Try again
        </button>
      </div>
    );
  }

  if (state.phase === WORKSPACE_PHASE.FAILED) {
    const message =
      state.reason === FAILURE_REASON.CLOSE_FAILED
        ? "We couldn't finish closing the previous account's data on this device. Try again, or reload the page."
        : "We couldn't open your shop data on this device.";
    return (
      <div className="auth-screen">
        <p role="alert" className="notice notice--danger">
          {message}
        </p>
        <button type="button" className="quiet-action touch-link" onClick={retry}>
          Try again
        </button>
      </div>
    );
  }

  return (
    <div className="auth-screen">
      <p role="status">Opening your shop&hellip;</p>
    </div>
  );
}
