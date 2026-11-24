'use strict';

const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const app = require('../src/app');
const config = require('../src/config');
const { pool } = require('../src/db');
const { createRefreshToken } = require('../src/services/token.service');
const { seedDemo, registerBody, DEMO_USER } = require('./helpers/fixtures');

const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');

const refresh = (refreshToken) => request(app).post('/api/v1/auth/refresh').send({ refreshToken });
const logout = (accessToken, refreshToken) => {
  const r = request(app).post('/api/v1/auth/logout').send({ refreshToken });
  return accessToken ? r.set('Authorization', `Bearer ${accessToken}`) : r;
};

/** Log in the demo user; returns the tokens object. */
async function loginDemo() {
  const res = await request(app)
    .post('/api/v1/auth/login')
    .send({ email: DEMO_USER.email, password: DEMO_USER.password })
    .expect(200);
  return res.body.data.tokens;
}

async function tokenRow(raw) {
  const { rows } = await pool.query(
    'SELECT family_id, used_at, revoked_at FROM refresh_tokens WHERE token_hash = $1',
    [sha256(raw)],
  );
  return rows[0];
}

const expectAuthError = (res, code) => {
  expect(res.status).toBe(401);
  expect(res.body).toEqual({ success: false, error: { code, message: expect.any(String) } });
};

beforeAll(async () => {
  await seedDemo();
});

// ---------------------------------------------------------------- A7 refresh
describe('A7 POST /api/v1/auth/refresh', () => {
  it('returns a brand-new pair in the same family and the old token stops working', async () => {
    const first = await loginDemo();

    const res = await refresh(first.refreshToken).expect(200);
    expect(res.body.success).toBe(true);
    expect(Object.keys(res.body.data)).toEqual(['tokens']);
    const { tokens } = res.body.data;
    expect(Object.keys(tokens).sort()).toEqual(['accessToken', 'accessTokenExpiresIn', 'refreshToken']);
    expect(tokens.accessTokenExpiresIn).toBe(900);
    expect(tokens.refreshToken).toMatch(/^[0-9a-f]{128}$/);
    expect(tokens.refreshToken).not.toBe(first.refreshToken);
    expect(tokens.accessToken).not.toBe(first.accessToken);

    const claims = jwt.verify(tokens.accessToken, config.jwtAccessSecret, { algorithms: ['HS256'] });
    expect(claims).toMatchObject({ sub: DEMO_USER.id, role: 'user' });

    const oldRow = await tokenRow(first.refreshToken);
    const newRow = await tokenRow(tokens.refreshToken);
    expect(oldRow.used_at).toBeInstanceOf(Date);
    expect(newRow.family_id).toBe(oldRow.family_id);
    expect(newRow.used_at).toBeNull();
    expect(newRow.revoked_at).toBeNull();

    // The new refresh token works, the old one does not.
    expectAuthError(await refresh(first.refreshToken), 'REFRESH_TOKEN_REUSED');
  });

  it('can rotate repeatedly along a chain', async () => {
    let { refreshToken } = await loginDemo();
    for (let i = 0; i < 3; i += 1) {
      const res = await refresh(refreshToken).expect(200);
      refreshToken = res.body.data.tokens.refreshToken;
    }
    const { rows } = await pool.query(
      'SELECT count(*)::int AS n FROM refresh_tokens WHERE family_id = $1',
      [(await tokenRow(refreshToken)).family_id],
    );
    expect(rows[0].n).toBe(4);
  });

  it('reusing an old token returns REFRESH_TOKEN_REUSED and kills the newest token of the family', async () => {
    const t1 = (await loginDemo()).refreshToken;
    const t2 = (await refresh(t1).expect(200)).body.data.tokens.refreshToken;
    const t3 = (await refresh(t2).expect(200)).body.data.tokens.refreshToken;
    const otherSession = (await loginDemo()).refreshToken; // different family, same user

    expectAuthError(await refresh(t1), 'REFRESH_TOKEN_REUSED');

    // Every token in the family is revoked, including the newest (t3).
    const familyId = (await tokenRow(t1)).family_id;
    const { rows } = await pool.query(
      'SELECT count(*) FILTER (WHERE revoked_at IS NULL)::int AS live FROM refresh_tokens WHERE family_id = $1',
      [familyId],
    );
    expect(rows[0].live).toBe(0);
    expectAuthError(await refresh(t3), 'REFRESH_TOKEN_REUSED');

    // Other sessions (other families) are untouched.
    await refresh(otherSession).expect(200);
  });

  it('lets only one of two parallel refreshes with the same token succeed', async () => {
    const { refreshToken } = await loginDemo();
    const results = await Promise.all([refresh(refreshToken), refresh(refreshToken)]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 401]);
    const failed = results.find((r) => r.status === 401);
    expect(failed.body.error.code).toBe('REFRESH_TOKEN_REUSED');
    // The loser's reuse revoked the whole family, so the winner's new token is dead too.
    const winner = results.find((r) => r.status === 200);
    expectAuthError(await refresh(winner.body.data.tokens.refreshToken), 'REFRESH_TOKEN_REUSED');
  });

  it('returns 401 REFRESH_TOKEN_EXPIRED for an expired token', async () => {
    const { refreshToken } = await loginDemo();
    await pool.query(
      `UPDATE refresh_tokens SET expires_at = now() - interval '1 minute' WHERE token_hash = $1`,
      [sha256(refreshToken)],
    );
    expectAuthError(await refresh(refreshToken), 'REFRESH_TOKEN_EXPIRED');
    expect((await tokenRow(refreshToken)).used_at).toBeNull(); // not rotated
  });

  it('returns 401 REFRESH_TOKEN_INVALID for an unknown token', async () => {
    expectAuthError(await refresh(crypto.randomBytes(64).toString('hex')), 'REFRESH_TOKEN_INVALID');
    expectAuthError(await refresh('garbage'), 'REFRESH_TOKEN_INVALID');
  });

  it('returns 401 REFRESH_TOKEN_INVALID for a web token sent to the app endpoint', async () => {
    const webToken = await createRefreshToken(pool, { accountId: DEMO_USER.id, client: 'web' });
    expectAuthError(await refresh(webToken), 'REFRESH_TOKEN_INVALID');
  });

  it('returns 400 VALIDATION_ERROR with fields.refreshToken when missing', async () => {
    const res = await request(app).post('/api/v1/auth/refresh').send({}).expect(400);
    expect(res.body.error).toEqual({
      code: 'VALIDATION_ERROR',
      message: 'Refresh token is required',
      fields: { refreshToken: 'Refresh token is required' },
    });
  });

  it('returns 401 ACCOUNT_DISABLED for a disabled account and revokes the family', async () => {
    const { refreshToken } = await loginDemo();
    await pool.query(`UPDATE accounts SET status = 'disabled' WHERE id = $1`, [DEMO_USER.id]);
    try {
      expectAuthError(await refresh(refreshToken), 'ACCOUNT_DISABLED');
      const row = await tokenRow(refreshToken);
      expect(row.used_at).toBeNull();
      expect(row.revoked_at).toBeInstanceOf(Date);
    } finally {
      await pool.query(`UPDATE accounts SET status = 'active' WHERE id = $1`, [DEMO_USER.id]);
    }
  });
});

// ---------------------------------------------------------------- A8 logout
describe('A8 POST /api/v1/auth/logout', () => {
  it('returns 200 data: null, revokes the family, and refresh then fails', async () => {
    const t1 = await loginDemo();
    const t2 = (await refresh(t1.refreshToken).expect(200)).body.data.tokens;

    const res = await logout(t2.accessToken, t2.refreshToken).expect(200);
    expect(res.body).toEqual({ success: true, data: null });

    const { rows } = await pool.query(
      'SELECT count(*) FILTER (WHERE revoked_at IS NULL)::int AS live FROM refresh_tokens WHERE family_id = $1',
      [(await tokenRow(t2.refreshToken)).family_id],
    );
    expect(rows[0].live).toBe(0);
    expectAuthError(await refresh(t2.refreshToken), 'REFRESH_TOKEN_REUSED');
  });

  it('returns 200 for an unknown refresh token', async () => {
    const { accessToken } = await loginDemo();
    const res = await logout(accessToken, crypto.randomBytes(64).toString('hex')).expect(200);
    expect(res.body).toEqual({ success: true, data: null });
  });

  it("does not revoke another account's token", async () => {
    const other = (await request(app).post('/api/v1/auth/register').send(registerBody()).expect(201)).body.data.tokens;
    const mine = await loginDemo();
    await logout(mine.accessToken, other.refreshToken).expect(200);
    await refresh(other.refreshToken).expect(200);
  });

  it('requires a Bearer access token (401 INVALID_TOKEN)', async () => {
    const { refreshToken } = await loginDemo();
    expectAuthError(await logout(null, refreshToken), 'INVALID_TOKEN');
    await refresh(refreshToken).expect(200); // still alive
  });
});
