// A JWT-shaped string for tests. Only the payload matters to ownerIdentity.js; the signature is junk.
const b64url = (value) =>
  btoa(typeof value === 'string' ? value : JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export function fakeJwt(payload) {
  return `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url(payload)}.signature`;
}

/** An access token whose owner (the `sub` claim) is `ownerId`. */
export const tokenFor = (ownerId) => fakeJwt({ sub: ownerId, iat: 1, exp: 9999999999 });
