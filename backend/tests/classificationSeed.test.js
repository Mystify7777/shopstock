// #39 slice 2: a default-seed upload inserts if absent and never changes an existing record.

import { test, describe, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/testDb.js';
import { createApp } from '../src/app.js';
import { signAccessToken } from '../src/services/tokenService.js';

const CONFIG = { jwtAccessSecret: 'test-secret' };
const auth = (userId) => ({ Authorization: `Bearer ${signAccessToken({ userId, secret: CONFIG.jwtAccessSecret, expiresIn: '15m' })}` });

const ROUTES = ['units', 'categories', 'locations', 'tags'];
const put = (route, body, owner = 'owner-a') =>
  request(createApp(CONFIG)).put(`/api/${route}/default-x`).set(auth(owner)).send({ id: 'default-x', ...body });
const seed = { name: 'Kg', archived: false, isDefault: true, seed: true };
const stored = async (route) =>
  (await request(createApp(CONFIG)).get(`/api/${route}?includeArchived=true`).set(auth('owner-a'))).body;

describe('default seed uploads', () => {
  before(connectTestDb);
  after(disconnectTestDb);
  beforeEach(clearTestDb);

  for (const route of ROUTES) {
    test(`${route}: inserts when absent, without storing the flag`, async () => {
      assert.equal((await put(route, seed)).status, 200);
      const [record] = await stored(route);
      assert.equal(record.name, 'Kg');
      assert.equal(record.archived, false);
      assert.equal(record.seed, undefined);
    });

    test(`${route}: a renamed and archived record survives a seed upload untouched`, async () => {
      await put(route, seed);
      const edited = (await put(route, { name: 'Kilo', archived: true, isDefault: true })).body;
      const res = await put(route, seed);
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, edited);
      assert.deepEqual(await stored(route), [edited]);
    });
  }

  test('an ordinary upload still renames and archives', async () => {
    await put('units', seed);
    await put('units', { name: 'Kilo', archived: true, isDefault: true });
    const [record] = await stored('units');
    assert.equal(record.name, 'Kilo');
    assert.equal(record.archived, true);
  });

  test('concurrent copies of one seed all succeed and leave one record', async () => {
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => put('units', seed)));
    assert.deepEqual(results.map((r) => r.status), [200, 200, 200, 200, 200]);
    assert.equal((await stored('units')).length, 1);
  });

  test("another owner's id is still a conflict", async () => {
    await put('units', seed);
    const res = await put('units', seed, 'owner-b');
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'CONFLICT');
  });
});
