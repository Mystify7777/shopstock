// Auth route tests that do NOT require MongoDB.
//
// Two kinds of test live here, and neither touches a database:
//
//   1. Through the real createApp(): requests that are rejected BEFORE
//      authService is ever invoked (the controller's own presence/type
//      checks) and the requireAuth-protected route's 401s.
//   2. Through the real auth router, controller, rate limiter and error
//      handler with a STUB authService, for everything that gets past
//      validation (the locked "logout needs no Authorization header"
//      contract, rate limiting, and how an unexpected service failure is
//      reported). The stub means these requests never reach Mongoose, so
//      nothing here depends on, or is slowed by, a missing connection.
//
// The real login/refresh/logout/password-change logic against a persisted
// user is Mongo-dependent and lives in tests/services/authService.test.js.
//
// RATE-LIMIT ISOLATION. authRateLimiter is ONE module-level instance shared
// by every app in this process and keyed by client IP. Only /login and
// /refresh pass through it. So:
//   - every test that reaches those routes does so through client(), which
//     gives it its own IP (and therefore its own counter);
//   - the only tests that share an IP deliberately are the two that verify
//     CUMULATIVE limiting, and they say so;
//   - createApp() is used only for requests that never reach the limiter
//     (/logout validation, PATCH /password), where it still proves the router
//     is mounted at /api/auth.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import express from 'express';
import mongoose from 'mongoose';
import { createApp } from '../src/app.js';
import { createAuthRouter } from '../src/routes/authRoutes.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { LOGIN_RATE_LIMIT_MAX_FAILED_ATTEMPTS, REFRESH_RATE_LIMIT_MAX_REQUESTS, loginAttemptWasCounted } from '../src/middleware/authRateLimiter.js';
import { AppError } from '../src/middleware/AppError.js';
import { captureUnhandledErrorLog } from './helpers/captureUnhandledErrorLog.js';

// This file never connects to MongoDB, and no test here should ever reach
// it. As a guard: if one accidentally did, Mongoose's default command
// buffering would wait its full timeout (10s) before failing. With
// bufferCommands: false such a call fails immediately instead, so a
// regression shows up as a fast, obvious failure rather than a slow one.
mongoose.set('bufferCommands', false);

const AUTH_CONFIG = {
  jwtAccessSecret: 'test-secret',
  jwtAccessExpiresIn: '15m',
  refreshTokenExpiresInDays: 90
};

// Only for requests that never reach the rate limiter (see header).
function testApp() {
  return createApp(AUTH_CONFIG);
}

// ---- stub-service app -------------------------------------------------------

/** A stand-in authService that records its calls and never touches a database. */
function stubAuthService(overrides = {}) {
  const calls = { login: [], refresh: [], logout: [], changePassword: [] };
  const service = {
    login: async (args) => {
      calls.login.push(args);
      return { accessToken: 'access-token', refreshToken: 'r'.repeat(64) };
    },
    refresh: async (args) => {
      calls.refresh.push(args);
      return { accessToken: 'access-token-2', refreshToken: 'q'.repeat(64) };
    },
    logout: async (args) => {
      calls.logout.push(args);
    },
    changePassword: async (args) => {
      calls.changePassword.push(args);
    },
    ...overrides
  };
  return { service, calls };
}

// The real auth router, controller, rate limiter and error handler around a
// given service. Mirrors how createApp() assembles them (json body parser,
// router at /api/auth, error handler last).
//
// Supertest connects from loopback. Trusting loopback proxies lets a request
// choose its client IP through X-Forwarded-For -- that is what client() does.
// The first middleware refuses any request that did NOT go through client(),
// so a test cannot silently fall back to the shared default key.
function routerApp(service) {
  const app = express();
  app.set('trust proxy', 'loopback');
  app.use((req, _res, next) => {
    if (!req.get('x-forwarded-for')) {
      return next(new Error('routerApp requests must be sent through client() so each test gets its own rate-limit key.'));
    }
    return next();
  });
  app.use(express.json());
  app.use('/api/auth', createAuthRouter(service, AUTH_CONFIG));
  app.use(errorHandler);
  return app;
}

let nextClientOctet = 0;
/** A fresh documentation-range (TEST-NET-3) address, unique within this file. */
function uniqueClientIp() {
  nextClientOctet += 1;
  return `203.0.113.${nextClientOctet}`;
}

/**
 * A client with its own IP. Called with just an app, it gets a fresh IP, so
 * ordinary tests can never inherit another test's rate-limit counter. Pass an
 * explicit `ip` only to share one counter ON PURPOSE across several requests.
 */
function client(app, ip = uniqueClientIp()) {
  return {
    ip,
    post: (path, body) => request(app).post(path).set('X-Forwarded-For', ip).send(body)
  };
}

const LOGOUT_BODY = { refreshToken: 'x'.repeat(64) };
const NO_CALLS = { login: [], refresh: [], logout: [], changePassword: [] };

describe('POST /api/auth/login validation', () => {
  for (const [label, body] of [
    ['a request with no body', {}],
    ['a request missing password', { username: 'shopowner' }],
    ['a request missing username', { password: 'x' }],
    ['a non-string username', { username: 123, password: 'x' }]
  ]) {
    test(`rejects ${label}, before the service is reached`, async () => {
      const { service, calls } = stubAuthService();
      const res = await client(routerApp(service)).post('/api/auth/login', body);
      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, 'VALIDATION_ERROR');
      assert.deepEqual(calls, NO_CALLS);
    });
  }
});

describe('POST /api/auth/refresh validation', () => {
  test('rejects a request with no refreshToken, before the service is reached', async () => {
    const { service, calls } = stubAuthService();
    const res = await client(routerApp(service)).post('/api/auth/refresh', {});
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, 'VALIDATION_ERROR');
    assert.deepEqual(calls, NO_CALLS);
  });
});

describe('POST /api/auth/logout validation', () => {
  test('rejects a request with no refreshToken (through the real createApp mount)', async () => {
    // /logout never reaches the rate limiter, so the real app is safe to use.
    const res = await request(testApp()).post('/api/auth/logout').send({});
    assert.equal(res.status, 400);
  });

  test('rejects a request with no refreshToken before the service is reached', async () => {
    const { service, calls } = stubAuthService();
    const res = await client(routerApp(service)).post('/api/auth/logout', {});
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, 'VALIDATION_ERROR');
    assert.deepEqual(calls, NO_CALLS);
  });

  test('does NOT require an Authorization header (locked contract)', async () => {
    // Locked contract: logout takes no access token. With a stub service the
    // request can be followed all the way through: it must reach the service
    // with the refresh token it sent, and succeed -- not be turned away by
    // an auth-required middleware (which would be a 401).
    const { service, calls } = stubAuthService();
    const res = await client(routerApp(service)).post('/api/auth/logout', LOGOUT_BODY);

    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { success: true });
    assert.deepEqual(calls.logout, [{ refreshToken: LOGOUT_BODY.refreshToken }]);
  });
});

describe('PATCH /api/auth/password requires a valid access token', () => {
  test('rejects a request with no Authorization header', async () => {
    const res = await request(testApp())
      .patch('/api/auth/password')
      .send({ currentPassword: 'a', newPassword: 'b' });
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, 'UNAUTHORIZED');
  });

  test('rejects a request with an invalid access token', async () => {
    const res = await request(testApp())
      .patch('/api/auth/password')
      .set('Authorization', 'Bearer not-a-real-token')
      .send({ currentPassword: 'a', newPassword: 'b' });
    assert.equal(res.status, 401);
  });
});

describe('isolation guard', () => {
  test('a request that bypasses client() is refused, so it cannot fall back to the shared default key', async (t) => {
    const logged = captureUnhandledErrorLog(t);
    const { service, calls } = stubAuthService();
    const res = await request(routerApp(service)).post('/api/auth/login').send({ username: 'x', password: 'y' });
    assert.equal(res.status, 500);
    assert.deepEqual(calls, NO_CALLS);
    assert.equal(logged.length, 1);
    assert.match(logged[0].message, /through client\(\)/);
  });
});

describe('auth rate limiting', () => {
  const RATE_LIMITED = { error: { code: 'RATE_LIMITED', message: 'Too many attempts. Try again later.' } };
  // A login that always fails, counting how many requests actually reached it.
  const wrongPassword = (counter = { reached: 0 }) => ({
    login: async () => {
      counter.reached += 1;
      throw new AppError('UNAUTHORIZED', 'Invalid username or password.');
    }
  });
  const goodLogin = { username: 'shopowner', password: 'secret' };

  test('a login response carries the standard rate-limit headers, and the request reached the service', async () => {
    const { service, calls } = stubAuthService();
    const res = await client(routerApp(service)).post('/api/auth/login', goodLogin);

    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.body).sort(), ['accessToken', 'refreshToken']);
    assert.deepEqual(
      calls.login.map(({ username, password }) => ({ username, password })),
      [goodLogin]
    );
    assert.equal(res.headers['ratelimit-limit'], String(LOGIN_RATE_LIMIT_MAX_FAILED_ATTEMPTS));
    // Only that the header is present and sensible. It is written while the request is
    // still counted, and a successful request is subtracted afterwards, so it is NOT the
    // budget left once the response is done. The next test checks the real counter.
    assert.ok(Number(res.headers['ratelimit-remaining']) <= LOGIN_RATE_LIMIT_MAX_FAILED_ATTEMPTS);
  });

  test('a successful login leaves the counter where it was: the next request starts from the same count', async () => {
    const { service } = stubAuthService();
    const shared = client(routerApp(service));
    const seen = [];
    for (let i = 0; i < 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const res = await shared.post('/api/auth/login', goodLogin);
      seen.push(res.headers['ratelimit-remaining']);
      // The subtraction happens once the response has finished; give it a moment.
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    // If a success stayed counted these would fall 9, 8, 7. They do not move.
    assert.deepEqual(seen, Array(3).fill(String(LOGIN_RATE_LIMIT_MAX_FAILED_ATTEMPTS - 1)));
  });

  test('/logout is NOT rate-limited (no rate-limit headers), and still reaches the service', async () => {
    const { service, calls } = stubAuthService();
    const res = await client(routerApp(service)).post('/api/auth/logout', LOGOUT_BODY);

    assert.equal(res.status, 200);
    assert.equal(calls.logout.length, 1);
    assert.equal(res.headers['ratelimit-limit'], undefined);
    assert.equal(res.headers['x-ratelimit-limit'], undefined);
  });

  test('/refresh is rate-limited with its OWN, larger budget', async () => {
    const { service } = stubAuthService();
    const res = await client(routerApp(service)).post('/api/auth/refresh', LOGOUT_BODY);
    assert.equal(res.status, 200);
    assert.equal(res.headers['ratelimit-limit'], String(REFRESH_RATE_LIMIT_MAX_REQUESTS));
    assert.ok(REFRESH_RATE_LIMIT_MAX_REQUESTS > LOGIN_RATE_LIMIT_MAX_FAILED_ATTEMPTS);
  });

  // ---- the tests below SHARE one IP on purpose: they verify cumulative limiting ----

  test('LOGIN counts FAILED attempts: exactly the limit is answered, the next is 429 RATE_LIMITED and never reaches the service', async () => {
    const counter = { reached: 0 };
    const { service } = stubAuthService(wrongPassword(counter));
    const shared = client(routerApp(service));
    const attempt = () => shared.post('/api/auth/login', { username: 'x', password: 'y' });

    for (let i = 1; i <= LOGIN_RATE_LIMIT_MAX_FAILED_ATTEMPTS; i += 1) {
      // Sequential on purpose: each failure must be counted before the next.
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await attempt()).status, 401, `failed attempt ${i} is answered`);
    }
    const blocked = await attempt();
    assert.equal(blocked.status, 429);
    assert.deepEqual(blocked.body, RATE_LIMITED);
    assert.equal(counter.reached, LOGIN_RATE_LIMIT_MAX_FAILED_ATTEMPTS, 'a blocked request must not reach the service');
  });

  test('LOGIN: SUCCESSFUL sign-ins do not use up the budget', async () => {
    const { service, calls } = stubAuthService();
    const shared = client(routerApp(service));
    const signIns = LOGIN_RATE_LIMIT_MAX_FAILED_ATTEMPTS * 3;
    for (let i = 0; i < signIns; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await shared.post('/api/auth/login', goodLogin)).status, 200);
    }
    assert.equal(calls.login.length, signIns);
  });

  test('LOGIN: successes between failures do not reset the count, so slow guessing is still stopped', async () => {
    let fail = true;
    const { service } = stubAuthService({
      login: async () => {
        if (fail) throw new AppError('UNAUTHORIZED', 'Invalid username or password.');
        return { accessToken: 'a', refreshToken: 'r'.repeat(64) };
      }
    });
    const shared = client(routerApp(service));
    for (let i = 0; i < LOGIN_RATE_LIMIT_MAX_FAILED_ATTEMPTS; i += 1) {
      fail = true;
      // eslint-disable-next-line no-await-in-loop
      await shared.post('/api/auth/login', goodLogin);
      fail = false;
      // eslint-disable-next-line no-await-in-loop
      await shared.post('/api/auth/login', goodLogin);
    }
    fail = true;
    assert.equal((await shared.post('/api/auth/login', goodLogin)).status, 429);
  });

  test('LOGIN: server errors (HTTP 500) do not use up the budget, while 400 and 401 still do', async (t) => {
    captureUnhandledErrorLog(t); // the 500s log the real error; keep the test output clean
    let outcome = 'boom';
    const { service } = stubAuthService({
      login: async () => {
        if (outcome === 'boom') throw new Error('database unavailable');
        throw new AppError('UNAUTHORIZED', 'Invalid username or password.');
      }
    });
    const shared = client(routerApp(service));
    const attempt = (body = { username: 'x', password: 'y' }) => shared.post('/api/auth/login', body);

    // Far more server errors than the budget: none of them counts.
    for (let i = 0; i < LOGIN_RATE_LIMIT_MAX_FAILED_ATTEMPTS * 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await attempt()).status, 500);
    }

    // The full budget is still there for real failed attempts: a 400 (malformed) and
    // 401s (wrong password) count, and only then is the next request blocked.
    outcome = 'wrong password';
    assert.equal((await attempt({})).status, 400);
    for (let i = 1; i < LOGIN_RATE_LIMIT_MAX_FAILED_ATTEMPTS; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await attempt()).status, 401, `failed attempt ${i + 1} is answered`);
    }
    assert.equal((await attempt()).status, 429);
  });

  test('which statuses count as a failed login attempt', () => {
    for (const status of [400, 401, 403, 404, 422, 429, 499]) assert.equal(loginAttemptWasCounted(status), true, String(status));
    for (const status of [200, 201, 204, 302, 399, 500, 502, 503, 599]) assert.equal(loginAttemptWasCounted(status), false, String(status));
  });

  test('a burst of refreshes (page reloads) does not block signing in from the same IP', async () => {
    const { service } = stubAuthService();
    const shared = client(routerApp(service));
    for (let i = 0; i < LOGIN_RATE_LIMIT_MAX_FAILED_ATTEMPTS * 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await shared.post('/api/auth/refresh', LOGOUT_BODY)).status, 200);
    }
    assert.equal((await shared.post('/api/auth/login', goodLogin)).status, 200);
  });

  test('REFRESH: exactly its limit is answered; the next is 429 RATE_LIMITED and never reaches the service', async () => {
    const { service, calls } = stubAuthService();
    const shared = client(routerApp(service));
    for (let i = 1; i <= REFRESH_RATE_LIMIT_MAX_REQUESTS; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await shared.post('/api/auth/refresh', LOGOUT_BODY)).status, 200, `refresh ${i} is within the limit`);
    }
    const blocked = await shared.post('/api/auth/refresh', LOGOUT_BODY);
    assert.equal(blocked.status, 429);
    assert.deepEqual(blocked.body, RATE_LIMITED);
    assert.equal(calls.refresh.length, REFRESH_RATE_LIMIT_MAX_REQUESTS);
  });

  test('the budgets are independent: a locked-out login leaves refresh working, and the reverse', async () => {
    const { service } = stubAuthService(wrongPassword());
    const app = routerApp(service);
    const a = client(app);
    for (let i = 0; i <= LOGIN_RATE_LIMIT_MAX_FAILED_ATTEMPTS; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await a.post('/api/auth/login', { username: 'x', password: 'y' });
    }
    assert.equal((await a.post('/api/auth/login', { username: 'x', password: 'y' })).status, 429);
    assert.equal((await a.post('/api/auth/refresh', LOGOUT_BODY)).status, 200, 'refresh is unaffected by a login lock-out');

    const b = client(app);
    for (let i = 0; i <= REFRESH_RATE_LIMIT_MAX_REQUESTS; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await b.post('/api/auth/refresh', LOGOUT_BODY);
    }
    assert.equal((await b.post('/api/auth/refresh', LOGOUT_BODY)).status, 429);
    assert.equal((await b.post('/api/auth/login', goodLogin)).status, 401, 'login is still answered after refresh is exhausted');
  });

  test('PER CLIENT: a blocked IP does not block a different one', async () => {
    const { service } = stubAuthService(wrongPassword());
    const app = routerApp(service);
    const noisy = client(app);
    const quiet = client(app);
    for (let i = 0; i <= LOGIN_RATE_LIMIT_MAX_FAILED_ATTEMPTS; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await noisy.post('/api/auth/login', { username: 'x', password: 'y' });
    }
    const noisyAgain = await noisy.post('/api/auth/login', { username: 'x', password: 'y' });
    const quietFirst = await quiet.post('/api/auth/login', { username: 'x', password: 'y' });

    assert.notEqual(noisy.ip, quiet.ip);
    assert.equal(noisyAgain.status, 429);
    assert.equal(quietFirst.status, 401, 'answered by the route (wrong password), not rate limited');
  });
});

describe('an unexpected service failure (for example the database being unavailable)', () => {
  // This is the behaviour the old tests were reaching by accident: with no
  // database connection, the real service throws a Mongoose error. It is
  // pinned here on purpose, with a stub that throws the same kind of error.
  const databaseError = () => {
    const error = new Error(
      'Cannot call `users.findOne()` before initial connection is complete if `bufferCommands = false`.'
    );
    error.name = 'MongooseError';
    return error;
  };

  for (const [label, path, body, method] of [
    ['login', '/api/auth/login', { username: 'shopowner', password: 'secret' }, 'login'],
    ['logout', '/api/auth/logout', LOGOUT_BODY, 'logout']
  ]) {
    test(`${label}: responds INTERNAL_ERROR without leaking the cause, and logs the real error once`, async (t) => {
      const logged = captureUnhandledErrorLog(t);
      const thrown = databaseError();
      const { service } = stubAuthService({
        [method]: async () => {
          throw thrown;
        }
      });

      const res = await client(routerApp(service)).post(path, body);

      assert.equal(res.status, 500);
      assert.deepEqual(res.body, { error: { code: 'INTERNAL_ERROR', message: 'Something went wrong.' } });
      assert.doesNotMatch(JSON.stringify(res.body), /findOne|Mongoose|bufferCommands|users/);
      // The server-side diagnostic is preserved (production behaviour).
      assert.equal(logged.length, 1);
      assert.equal(logged[0], thrown);
    });
  }
});
