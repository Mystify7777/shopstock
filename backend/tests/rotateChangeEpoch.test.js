// #39 P1: the epoch rotation script. It must change exactly one thing (one counter's epoch), only
// when told precisely what it is changing, and must refuse everything else without touching data.

import { test, describe, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import mongoose from 'mongoose';
import request from 'supertest';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/testDb.js';
import { createApp } from '../src/app.js';
import { plain } from './helpers/plainOutput.js';
import { signAccessToken } from '../src/services/tokenService.js';
import { Change, ChangeCounter } from '../src/models/changeLogModel.js';
import { rotateChangeEpoch, RotationRefused } from '../src/scripts/rotateChangeEpoch.js';

const CONFIG = { jwtAccessSecret: 'test-secret' };
const A = 'owner-a';
const B = 'owner-b';
const app = createApp(CONFIG);
const auth = (id) => ({ Authorization: `Bearer ${signAccessToken({ userId: id, secret: CONFIG.jwtAccessSecret, expiresIn: '15m' })}` });
const put = (owner, path, body) => request(app).put(`/api/${path}`).set(auth(owner)).send(body);
const counterOf = (owner = A) => ChangeCounter.collection.findOne({ _id: owner });
const logSize = () => Change.countDocuments();

describe('rotateChangeEpoch', () => {
  before(connectTestDb);
  after(disconnectTestDb);
  let epoch;
  beforeEach(async () => {
    await clearTestDb();
    await put(A, 'units/u1', { name: 'Kg' });
    await put(A, 'units/u2', { name: 'L' });
    await put(B, 'units/u1', { name: 'Kg' });
    epoch = (await counterOf()).epoch;
  });

  test('rotates the epoch and nothing else: same revision, same log, other owners untouched', async () => {
    const otherBefore = await counterOf(B);
    const logBefore = await Change.find({}).sort({ ownerId: 1, rev: 1 }).lean();
    const r = await rotateChangeEpoch({ owner: A, expectEpoch: epoch });
    assert.equal(r.rotated, true);
    assert.equal(r.oldEpoch, epoch);
    assert.match(r.newEpoch, /^[0-9a-f-]{36}$/);
    assert.notEqual(r.newEpoch, epoch);
    const after = await counterOf();
    assert.deepEqual([after.epoch, after.rev], [r.newEpoch, 2]);
    assert.deepEqual(await counterOf(B), otherBefore);
    assert.deepEqual(await Change.find({}).sort({ ownerId: 1, rev: 1 }).lean(), logBefore);
  });

  test('the API serves the new epoch, and the next write keeps it', async () => {
    const { newEpoch } = await rotateChangeEpoch({ owner: A, expectEpoch: epoch });
    const get = () => request(app).get('/api/changes?since=0').set(auth(A));
    assert.equal((await get()).body.epoch, newEpoch);
    await put(A, 'units/u3', { name: 'g' });
    assert.equal((await get()).body.epoch, newEpoch);
    assert.equal((await get()).body.head, 3);
  });

  test('running it again with the same arguments is refused and changes nothing', async () => {
    const first = await rotateChangeEpoch({ owner: A, expectEpoch: epoch });
    await assert.rejects(rotateChangeEpoch({ owner: A, expectEpoch: epoch }), (err) => {
      assert.ok(err instanceof RotationRefused);
      assert.match(err.message, /Already rotated\? Nothing was changed/);
      return true;
    });
    assert.equal((await counterOf()).epoch, first.newEpoch);
  });

  test('two rotations racing on the same expectation: exactly one wins', async () => {
    const results = await Promise.allSettled([1, 2, 3, 4].map(() => rotateChangeEpoch({ owner: A, expectEpoch: epoch })));
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.ok(results.filter((r) => r.status === 'rejected').every((r) => r.reason instanceof RotationRefused));
    const winner = results.find((r) => r.status === 'fulfilled').value;
    assert.equal((await counterOf()).epoch, winner.newEpoch);
  });

  test('a wrong expected epoch is refused', async () => {
    await assert.rejects(rotateChangeEpoch({ owner: A, expectEpoch: 'not-it' }), RotationRefused);
    await assert.rejects(rotateChangeEpoch({ owner: A, expectEpoch: 'none' }), RotationRefused); // it has one
    assert.equal((await counterOf()).epoch, epoch);
  });

  test('`none` rotates (stamps) a counter that has no epoch, and only then', async () => {
    await ChangeCounter.collection.updateOne({ _id: A }, { $unset: { epoch: '' } });
    await assert.rejects(rotateChangeEpoch({ owner: A, expectEpoch: epoch }), RotationRefused);
    const r = await rotateChangeEpoch({ owner: A, expectEpoch: 'none' });
    assert.equal(r.oldEpoch, null);
    assert.equal((await counterOf()).epoch, r.newEpoch);
  });

  test('an owner with no counter is refused, and no counter is created', async () => {
    await assert.rejects(rotateChangeEpoch({ owner: 'nobody', expectEpoch: 'none' }), /no change counter/);
    assert.equal(await ChangeCounter.countDocuments({ _id: 'nobody' }), 0);
  });

  test('a dry run reports and changes nothing', async () => {
    const before = await counterOf();
    const r = await rotateChangeEpoch({ owner: A, expectEpoch: epoch, dryRun: true });
    assert.deepEqual([r.rotated, r.dryRun, r.oldEpoch, r.newEpoch], [false, true, epoch, null]);
    assert.deepEqual(await counterOf(), before);
    await assert.rejects(rotateChangeEpoch({ owner: A, expectEpoch: 'wrong', dryRun: true }), RotationRefused); // a dry run checks too
  });

  test('owner and expected epoch are both required', async () => {
    await assert.rejects(rotateChangeEpoch({ expectEpoch: epoch }), /--owner is required/);
    await assert.rejects(rotateChangeEpoch({ owner: A }), /--expect-epoch is required/);
    await assert.rejects(rotateChangeEpoch({ owner: A, expectEpoch: '' }), RotationRefused);
    assert.equal((await counterOf()).epoch, epoch);
  });

  test('it takes no revision and appends no log entry', async () => {
    const entries = await logSize();
    await rotateChangeEpoch({ owner: A, expectEpoch: epoch });
    assert.equal(await logSize(), entries);
  });

  describe('command line', () => {
    const uriFor = (db) => {
      const url = new URL(mongoose.connection.getClient().s.url);
      url.pathname = `/${db}`;
      return url.toString();
    };
    const run = (args, env) =>
      spawnSync(process.execPath, ['src/scripts/rotateChangeEpoch.js', ...args], { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 60_000 });

    test('without the three required flags it prints usage and exits 2, before connecting', () => {
      const r = run(['--owner', A], { MONGODB_URI: 'mongodb://127.0.0.1:1/x?serverSelectionTimeoutMS=300' });
      assert.equal(r.status, 2);
      assert.match(plain(r.stderr), /Usage:/);
    });

    test('without MONGODB_URI it refuses, and a .env file is never read', () => {
      const r = run(['--confirm-database', 'x', '--owner', A, '--expect-epoch', 'none'], { MONGODB_URI: '' });
      assert.equal(r.status, 2);
      assert.match(plain(r.stderr), /MONGODB_URI is not set/);
    });

    test('a --confirm-database that is not the connected database changes nothing', async () => {
      const dbName = mongoose.connection.name;
      const r = run(['--confirm-database', 'some_other_db', '--owner', A, '--expect-epoch', epoch], { MONGODB_URI: uriFor(dbName) });
      assert.equal(r.status, 2, plain(r.stdout + r.stderr));
      assert.match(plain(r.stderr), new RegExp(`Connected to database "${dbName}"`));
      assert.equal((await counterOf()).epoch, epoch);
    });

    test('with the right database it rotates, prints database, owner and both epochs, and never the URI', async () => {
      const dbName = mongoose.connection.name;
      const uri = uriFor(dbName);
      const r = run(['--confirm-database', dbName, '--owner', A, '--expect-epoch', epoch], { MONGODB_URI: uri });
      assert.equal(r.status, 0, plain(r.stdout + r.stderr));
      const now = (await counterOf()).epoch;
      assert.notEqual(now, epoch);
      const out = plain(r.stdout);
      const err = plain(r.stderr);
      assert.ok(out.includes(`Old epoch: ${epoch}`) && out.includes(`New epoch: ${now}`), out);
      assert.ok(out.includes(`Database: ${dbName}`) && out.includes(A));
      assert.ok(!out.includes(uri) && !err.includes(uri) && !/mongodb:\/\//.test(out + err));
      const again = run(['--confirm-database', dbName, '--owner', A, '--expect-epoch', epoch], { MONGODB_URI: uri });
      assert.equal(again.status, 1); // the repeat is rejected
      assert.equal((await counterOf()).epoch, now);
    });

    test('--dry-run through the command line changes nothing', async () => {
      const dbName = mongoose.connection.name;
      const r = run(['--confirm-database', dbName, '--owner', A, '--expect-epoch', epoch, '--dry-run'], { MONGODB_URI: uriFor(dbName) });
      assert.equal(r.status, 0, plain(r.stdout + r.stderr));
      assert.match(plain(r.stdout), /Dry run: nothing was changed/);
      assert.equal((await counterOf()).epoch, epoch);
    });
  });

  test('nothing in the application can run it: no source file imports or launches it', () => {
    const files = [];
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        if (name === 'node_modules') continue;
        const full = join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.(js|mjs|json)$/.test(name)) files.push(full);
      }
    };
    walk('src');
    files.push('server.js');
    // A comment may name the script; nothing may import, require or launch it.
    const loads = /(?:from\s*|import\s*\(\s*|require\s*\(\s*|spawn\w*\s*\([^)]*)['"][^'"]*rotateChangeEpoch/;
    assert.deepEqual(files.filter((f) => loads.test(readFileSync(f, 'utf8'))), []);
    assert.equal(JSON.parse(readFileSync('package.json', 'utf8')).scripts.start, 'node server.js');
  });
});
