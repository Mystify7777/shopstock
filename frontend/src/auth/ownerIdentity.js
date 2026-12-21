// Which shop account a device's local data belongs to.
//
// The owner id is the access token's `sub` claim (the server signs it; see
// backend/src/services/tokenService.js). The client reads it ONLY to choose which local
// database to open and to check that a drain is running for the account that is signed in. It is
// never an authorization decision: the server verifies the token on every request.
//
// The payload is decoded without verifying the signature, on purpose, so an unreadable or
// unexpected token yields `null` ("no owner") and never an owner the code invented.

const OWNER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** @param {unknown} id @returns {boolean} true if `id` is safe to use in a database name */
export function isValidOwnerId(id) {
  return typeof id === 'string' && OWNER_ID_PATTERN.test(id);
}

/**
 * @param {unknown} accessToken
 * @returns {string|null} the token's `sub`, or null if the token is missing, is not a JWT, has no
 *   `sub`, or the `sub` is not a valid owner id
 */
export function ownerIdFromAccessToken(accessToken) {
  if (typeof accessToken !== 'string') return null;
  const parts = accessToken.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const bytes = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
    const payload = JSON.parse(new TextDecoder().decode(bytes));
    return payload && isValidOwnerId(payload.sub) ? payload.sub : null;
  } catch {
    return null;
  }
}
