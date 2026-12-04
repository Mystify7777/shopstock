// Rate-limit configuration for authentication endpoints. Isolated here
// (not inlined in route files) so the limits are easy to find and tune
// without hunting through route code. Applied to POST /login and
// POST /refresh only -- NOT /password, which is a separate authenticated
// operation with different abuse characteristics (an attacker without a
// valid access token cannot reach it at all).
//
// Two limiters, two separate counters (issue #45). They used to be one: login
// and refresh shared a single 10-per-15-minutes budget per IP, and because the
// app refreshes its session on every full page load, about ten reloads locked
// the owner out of signing in.
//
//   login    counts FAILED attempts only. Brute-forcing a password is the abuse
//            this protects against, and a successful sign-in is not an attempt
//            worth limiting. Failed means a response status of 400 to 499, so a
//            malformed or wrong-credentials request counts. A server error (500
//            and above, for example the database being down) is NOT the user's
//            failed attempt and does not use up their budget.
//   refresh  counts every request, but has its own, much larger budget. A
//            refresh token is a long random secret that cannot be guessed, so
//            the limit only bounds abuse; it must not get in the way of normal
//            use (page loads, a token expiring mid-session).
//
// The numbers are initial operational limits, not researched values: there is
// no PRD guidance to derive a "correct" number from. Review them against real
// use. Both counters live in this process's memory, so on a serverless host
// each instance counts for itself and the limits are best-effort. A shared
// store would be a separate piece of work.

import rateLimit from 'express-rate-limit';

export const AUTH_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
export const LOGIN_RATE_LIMIT_MAX_FAILED_ATTEMPTS = 10; // per IP, per window
export const REFRESH_RATE_LIMIT_MAX_REQUESTS = 60; // per IP, per window

const RATE_LIMITED_BODY = {
  error: { code: 'RATE_LIMITED', message: 'Too many attempts. Try again later.' }
};

// A request is "successful" (and so is not counted) unless the client got a 4xx.
// The library's default treats only statuses below 400 as successful, which would
// count a 5xx against the user.
export const loginAttemptWasCounted = (status) => status >= 400 && status < 500;

export const loginRateLimiter = rateLimit({
  windowMs: AUTH_RATE_LIMIT_WINDOW_MS,
  max: LOGIN_RATE_LIMIT_MAX_FAILED_ATTEMPTS,
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_req, res) => !loginAttemptWasCounted(res.statusCode),
  standardHeaders: true,
  legacyHeaders: false,
  message: RATE_LIMITED_BODY
});

export const refreshRateLimiter = rateLimit({
  windowMs: AUTH_RATE_LIMIT_WINDOW_MS,
  max: REFRESH_RATE_LIMIT_MAX_REQUESTS,
  standardHeaders: true,
  legacyHeaders: false,
  message: RATE_LIMITED_BODY
});
