// Controllable stand-ins for the device-level pieces, for workspace tests. The real authManager,
// sessionStore and apiClient are covered by their own tests; these only need to say who is signed
// in and record what is sent, and to whom.

import { tokenFor } from './fakeJwt.js';

export function createFakeSession() {
  let status = 'unauthenticated';
  let memoryOwner = null; // from the access token, only while signed in
  let stored = null; // { refreshToken, ownerId } as the session row holds it
  const listeners = new Set();
  const notify = () => listeners.forEach((l) => l(status));

  const authManager = {
    getStatus: () => status,
    getOwnerId: () => memoryOwner,
    getAccessToken: () => (memoryOwner ? tokenFor(memoryOwner) : null),
    subscribe: (listener) => (listeners.add(listener), () => listeners.delete(listener)),
    restoreSession: async () => {},
  };
  const sessionStore = {
    getRefreshToken: async () => stored?.refreshToken ?? null,
    getOwnerId: async () => stored?.ownerId ?? null,
  };

  return {
    authManager,
    sessionStore,
    /** Sign in as `ownerId` (or with a token that carries none, if ownerId is null). */
    signIn(ownerId) {
      status = 'authenticated';
      memoryOwner = ownerId;
      stored = { refreshToken: `refresh-${ownerId ?? 'none'}`, ownerId };
      notify();
    },
    /** The device restarts offline: a session is stored but nobody is signed in. */
    goOffline() {
      status = 'unauthenticated';
      memoryOwner = null;
      notify();
    },
    /** A session stored by an older version: a refresh token and no owner. */
    storeSessionWithoutOwner() {
      status = 'unauthenticated';
      memoryOwner = null;
      stored = { refreshToken: 'old-refresh', ownerId: null };
    },
    signOut() {
      status = 'unauthenticated';
      memoryOwner = null;
      stored = null;
      notify();
    },
    storedOwner: () => stored?.ownerId ?? null,
    /** How many subscribers are registered on authManager (to prove teardown unregisters them). */
    listenerCount: () => listeners.size,
  };
}

/** An apiClient that succeeds and records every request with the owner whose token was current. */
export function createFakeApiClient(session, { hold } = {}) {
  const requests = [];
  return {
    requests,
    request: async (request) => {
      const record = { ...request, sentAs: session.authManager.getOwnerId() };
      requests.push(record);
      if (hold) await hold(record);
      return { ok: true };
    },
  };
}
