import { describe, it, expect } from 'vitest';
import { isValidOwnerId, ownerIdFromAccessToken } from './ownerIdentity.js';
import { fakeJwt, tokenFor } from '../../tests/helpers/fakeJwt.js';

describe('isValidOwnerId', () => {
  it('accepts ids that are safe in a database name', () => {
    for (const id of ['507f1f77bcf86cd799439011', 'owner-a', 'owner_B', 'a', 'x'.repeat(64)]) {
      expect(isValidOwnerId(id), id).toBe(true);
    }
  });
  it('rejects everything else', () => {
    for (const id of ['', ' ', 'a b', 'a/b', 'a.b', 'a:b', '../x', 'ünï', 'x'.repeat(65), null, undefined, 12, {}, [], ['a']]) {
      expect(isValidOwnerId(id), String(id)).toBe(false);
    }
  });
});

describe('ownerIdFromAccessToken', () => {
  it('reads the sub claim', () => {
    expect(ownerIdFromAccessToken(tokenFor('507f1f77bcf86cd799439011'))).toBe('507f1f77bcf86cd799439011');
  });
  it('handles base64url characters and missing padding', () => {
    // a payload whose base64 contains - and _ once converted
    const sub = 'owner-with-long-ish-id_123';
    const token = fakeJwt({ sub, note: '???>>>~~~' });
    expect(ownerIdFromAccessToken(token)).toBe(sub);
  });
  it('is null for anything that is not a usable JWT', () => {
    const cases = [
      undefined, null, '', 'access-1', 12, {}, 'a.b', 'a.b.c.d', 'a..c', '...',
      'x.!!!notbase64!!!.y',
      fakeJwt({}),
      fakeJwt({ sub: '' }),
      fakeJwt({ sub: 123 }),
      fakeJwt({ sub: null }),
      fakeJwt({ sub: 'a/b' }),
      fakeJwt({ sub: '../../etc' }),
      fakeJwt({ sub: 'x'.repeat(65) }),
      fakeJwt([]),
      fakeJwt('just a string'),
    ];
    for (const token of cases) expect(ownerIdFromAccessToken(token), String(token)).toBeNull();
  });
  it('never throws on a payload that is not JSON', () => {
    const notJson = `${btoa('{"alg":"x"}')}.${btoa('not json')}.sig`;
    expect(ownerIdFromAccessToken(notJson)).toBeNull();
  });
});
