// Session store — Dexie `session` table persistence.
//
// The `session` table (frontend/src/data/db/schema.js: `session: 'key'`) is
// a single-row key-value store. Per the locked Phase 6B2 contract it holds the
// refresh token needed to restore an authenticated session on startup, and,
// since #39 P2, the id of the account (owner) that token belongs to:
// `{ refreshToken }` or `{ refreshToken, ownerId }`. Nothing else. The owner
// lives in the same row so it is set, replaced and cleared with the credential
// and can never outlive it. The access token is NEVER persisted here or
// anywhere else durable — it lives in memory only, owned by authManager.js.
//
// This file owns:
//   - reading the persisted refresh token and its owner
//   - persisting a refresh token with its owner (login, successful refresh rotation)
//   - clearing the persisted refresh token (logout, failed refresh)
//
// This file does NOT own:
//   - any HTTP call (that's authClient.js)
//   - authentication state / in-memory access token (that's authManager.js)
//   - single-flight refresh coordination (that's authManager.js)
//   - deciding WHEN to persist/clear — callers (authManager.js) decide;
//     this module only performs the requested read/write/clear

import { isValidOwnerId } from './ownerIdentity.js';

const SESSION_KEY = 'current';

/**
 * @param {import('dexie').Dexie} db A database instance from createDatabase().
 * @returns {{
 *   getRefreshToken: () => Promise<string|null>,
 *   getOwnerId: () => Promise<string|null>,
 *   setRefreshToken: (refreshToken: string, ownerId?: string|null) => Promise<void>,
 *   clearRefreshToken: () => Promise<void>,
 * }}
 */
export function createSessionStore(db) {
  /**
   * Read the persisted refresh token.
   *
   * @returns {Promise<string|null>} The refresh token, or null if no
   *   session record exists, or the record exists but has no refreshToken
   *   (both are treated as "no persisted session" — a missing record is a
   *   normal unauthenticated state, per the locked contract).
   */
  async function getRefreshToken() {
    const record = await db.session.get(SESSION_KEY);
    if (!record || typeof record.value !== 'object' || record.value === null) {
      return null;
    }
    return record.value.refreshToken ?? null;
  }

  /**
   * The account the persisted session belongs to (#39 P2), or null if the session record has none
   * (no session, or one written before owner ids were stored). It lives in the same row as the
   * refresh token, so it cannot outlive the credential: clearing or replacing one is clearing or
   * replacing the other.
   *
   * @returns {Promise<string|null>}
   */
  async function getOwnerId() {
    const record = await db.session.get(SESSION_KEY);
    const ownerId = record?.value?.ownerId;
    return isValidOwnerId(ownerId) ? ownerId : null;
  }

  /**
   * Persist a refresh token, replacing any previously stored value.
   *
   * A successful call fully overwrites the prior session record — this is
   * a single-row table, so there is no notion of merging with existing
   * fields: an owner stored with the previous token is never kept. The
   * persisted shape is intentionally minimal: `{ refreshToken }`, plus
   * `ownerId` when one is given (#39 P2).
   *
   * @param {string} refreshToken
   * @param {string|null} [ownerId] the account this token belongs to. Optional: a token whose
   *   owner cannot be read is stored without one, and a previously stored owner is never kept.
   */
  async function setRefreshToken(refreshToken, ownerId = null) {
    if (typeof refreshToken !== 'string' || refreshToken.length === 0) {
      throw new TypeError(
        'setRefreshToken() requires a non-empty string refreshToken.'
      );
    }
    if (ownerId !== null && !isValidOwnerId(ownerId)) {
      throw new TypeError('setRefreshToken() ownerId must be a valid owner id or null.');
    }
    await db.session.put({
      key: SESSION_KEY,
      value: ownerId === null ? { refreshToken } : { refreshToken, ownerId }
    });
  }

  /**
   * Clear the persisted refresh token entirely (delete the row, not just
   * null out the field) — used on logout and on failed session
   * restoration, per the locked contract ("failed refresh clears the
   * persisted refresh credential").
   */
  async function clearRefreshToken() {
    await db.session.delete(SESSION_KEY);
  }

  return { getRefreshToken, getOwnerId, setRefreshToken, clearRefreshToken };
}
