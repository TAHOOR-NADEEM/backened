'use strict';

const crypto = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const config = require('../src/config');
const { requireAuth, ROLES } = require('../src/middleware/requireAuth');
const { signAccessToken } = require('../src/services/token.service');
const { errorHandler, notFoundHandler } = require('../src/middleware/errorHandler');
const { sendSuccess } = require('../src/utils/response');

// Test-only app with one protected route, using the real middleware + error handler.
const app = express();
app.get('/protected', requireAuth([ROLES.USER]), (req, res) => sendSuccess(res, req.auth));
app.use(notFoundHandler);
app.use(errorHandler);

const ACCOUNT_ID = crypto.randomUUID();
const get = (token) => {
  const r = request(app).get('/protected');
  return token === undefined ? r : r.set('Authorization', `Bearer ${token}`);
};

/** A token with our real secret whose exp is in the past. */
const expiredToken = (role = 'user') => {
  const now = Math.floor(Date.now() / 1000);
  return jwt.sign(
    { sub: ACCOUNT_ID, role, jti: crypto.randomUUID(), iat: now - 1000, exp: now - 100 },
    config.jwtAccessSecret,
    { algorithm: 'HS256' },
  );
};

const expectError = (res, status, code) => {
  expect(res.status).toBe(status);
  expect(res.body).toEqual({ success: false, error: { code, message: expect.any(String) } });
};

describe('requireAuth(roles)', () => {
  it('accepts a valid user token and sets req.auth', async () => {
    const res = await get(signAccessToken({ id: ACCOUNT_ID, role: 'user' })).expect(200);
    expect(res.body.data).toEqual({ accountId: ACCOUNT_ID, role: 'user', jti: expect.any(String) });
  });

  it('returns 401 TOKEN_EXPIRED for a validly signed but expired token', async () => {
    expectError(await get(expiredToken()), 401, 'TOKEN_EXPIRED');
  });

  it('returns 401 INVALID_TOKEN for a tampered token', async () => {
    const token = signAccessToken({ id: ACCOUNT_ID, role: 'user' });
    const [h, p, s] = token.split('.');
    // Change the payload (role -> admin) but keep the old signature.
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, 'base64url')), role: 'admin' }))
      .toString('base64url');
    expectError(await get(`${h}.${forged}.${s}`), 401, 'INVALID_TOKEN');
    // Flip a character in the signature.
    const badSig = s.slice(0, -2) + (s.at(-2) === 'A' ? 'B' : 'A') + s.at(-1);
    expectError(await get(`${h}.${p}.${badSig}`), 401, 'INVALID_TOKEN');
  });

  it('returns INVALID_TOKEN (not TOKEN_EXPIRED) for an expired token with a bad signature', async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = jwt.sign({ sub: ACCOUNT_ID, role: 'user', jti: 'x', exp: now - 100 }, 'some-other-secret-that-is-long-enough');
    expectError(await get(token), 401, 'INVALID_TOKEN');
  });

  it('returns 401 INVALID_TOKEN for a token signed with another secret', async () => {
    const token = jwt.sign({ role: 'user' }, 'x'.repeat(40), { subject: ACCOUNT_ID, jwtid: 'j', expiresIn: 900 });
    expectError(await get(token), 401, 'INVALID_TOKEN');
  });

  it('returns 401 INVALID_TOKEN for an unsigned (alg: none) token', async () => {
    const token = jwt.sign({ role: 'user', sub: ACCOUNT_ID, jti: 'j' }, null, { algorithm: 'none' });
    expectError(await get(token), 401, 'INVALID_TOKEN');
  });

  it.each([
    ['no header', undefined],
    ['garbage', 'not-a-jwt'],
    ['empty bearer', ''],
  ])('returns 401 INVALID_TOKEN for %s', async (_, token) => {
    expectError(await get(token), 401, 'INVALID_TOKEN');
  });

  it('returns 401 INVALID_TOKEN for a non-Bearer scheme', async () => {
    const token = signAccessToken({ id: ACCOUNT_ID, role: 'user' });
    expectError(await request(app).get('/protected').set('Authorization', `Basic ${token}`), 401, 'INVALID_TOKEN');
  });

  it.each(['ngo', 'admin'])('returns 403 FORBIDDEN for a valid %s token on an app route', async (role) => {
    expectError(await get(signAccessToken({ id: ACCOUNT_ID, role })), 403, 'FORBIDDEN');
  });
});
