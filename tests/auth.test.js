'use strict';

const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const app = require('../src/app');
const config = require('../src/config');
const { pool } = require('../src/db');
const { setRateLimitInTests } = require('../src/middleware/rateLimit');
const { seedDemo, registerBody, DEMO_USER, USER_KEYS, ISO_Z } = require('./helpers/fixtures');

const INVALID_CREDENTIALS_MSG = 'Incorrect email or password. Please try again.';
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');

const login = (body) => request(app).post('/api/v1/auth/login').send(body);
const register = (body) => request(app).post('/api/v1/auth/register').send(body);
const checkEmail = (body) => request(app).post('/api/v1/auth/check-email').send(body);

function expectTokens(tokens) {
  expect(Object.keys(tokens).sort()).toEqual(['accessToken', 'accessTokenExpiresIn', 'refreshToken']);
  expect(tokens.accessTokenExpiresIn).toBe(900);
  expect(tokens.refreshToken).toMatch(/^[0-9a-f]{128}$/); // 64 random bytes, hex
  const claims = jwt.verify(tokens.accessToken, config.jwtAccessSecret, { algorithms: ['HS256'] });
  expect(Object.keys(claims).sort()).toEqual(['exp', 'iat', 'jti', 'role', 'sub']);
  expect(claims.exp - claims.iat).toBe(900);
  expect(claims.role).toBe('user');
  return claims;
}

beforeAll(async () => {
  await seedDemo();
});

// ---------------------------------------------------------------- A1 login
describe('A1 POST /api/v1/auth/login', () => {
  it('logs in the seeded demo user and returns { user, tokens }', async () => {
    const res = await login({ email: DEMO_USER.email, password: DEMO_USER.password }).expect(200);

    expect(res.body.success).toBe(true);
    expect(Object.keys(res.body.data).sort()).toEqual(['tokens', 'user']);

    const { user, tokens } = res.body.data;
    expect(Object.keys(user)).toEqual(USER_KEYS);
    expect(user).toEqual({
      id: DEMO_USER.id,
      fullName: 'Ayesha Khan',
      age: 24,
      email: 'ayesha@cipher.pk',
      gender: 'Female',
      nationality: 'Pakistani',
      province: 'Punjab',
      city: 'Lahore',
      address: 'House 12, Street 4, Gulberg III',
      cnic: '35202-1234567-8',
      isVerified: true,
      faceEnrolled: true,
      createdAt: '2026-10-18T09:12:00.000Z',
    });
    expect(JSON.stringify(res.body)).not.toMatch(/password|hash/i);

    const claims = expectTokens(tokens);
    expect(claims.sub).toBe(DEMO_USER.id);

    // Only the SHA-256 hash is stored, as a mobile token valid ~30 days.
    const { rows } = await pool.query(
      `SELECT token_hash, client, family_id, user_agent,
              round(extract(epoch FROM expires_at - created_at) / 86400) AS days
         FROM refresh_tokens WHERE account_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [DEMO_USER.id],
    );
    expect(rows[0].token_hash).toBe(sha256(tokens.refreshToken));
    expect(rows[0].client).toBe('mobile');
    expect(rows[0].family_id).toEqual(expect.any(String));
    expect(Number(rows[0].days)).toBe(30);
    const raw = await pool.query('SELECT 1 FROM refresh_tokens WHERE token_hash = $1', [tokens.refreshToken]);
    expect(raw.rowCount).toBe(0);
  });

  it('updates last_login_at', async () => {
    await pool.query('UPDATE accounts SET last_login_at = NULL WHERE id = $1', [DEMO_USER.id]);
    await login({ email: DEMO_USER.email, password: DEMO_USER.password }).expect(200);
    const { rows } = await pool.query('SELECT last_login_at FROM accounts WHERE id = $1', [DEMO_USER.id]);
    expect(rows[0].last_login_at).toBeInstanceOf(Date);
  });

  it('trims and lower-cases the email before lookup', async () => {
    await login({ email: '  AYESHA@Cipher.PK ', password: DEMO_USER.password }).expect(200);
  });

  it('starts a new token family on every login', async () => {
    const a = await login({ email: DEMO_USER.email, password: DEMO_USER.password });
    const b = await login({ email: DEMO_USER.email, password: DEMO_USER.password });
    const { rows } = await pool.query(
      'SELECT token_hash, family_id FROM refresh_tokens WHERE token_hash = ANY($1)',
      [[sha256(a.body.data.tokens.refreshToken), sha256(b.body.data.tokens.refreshToken)]],
    );
    expect(rows).toHaveLength(2);
    expect(rows[0].family_id).not.toBe(rows[1].family_id);
  });

  it('rejects a wrong password with 401 INVALID_CREDENTIALS', async () => {
    const res = await login({ email: DEMO_USER.email, password: 'Wrong@1234' }).expect(401);
    expect(res.body).toEqual({
      success: false,
      error: { code: 'INVALID_CREDENTIALS', message: INVALID_CREDENTIALS_MSG },
    });
  });

  it('returns the exact same response for an unknown email', async () => {
    const res = await login({ email: 'nobody@cipher.pk', password: 'Wrong@1234' }).expect(401);
    expect(res.body).toEqual({
      success: false,
      error: { code: 'INVALID_CREDENTIALS', message: INVALID_CREDENTIALS_MSG },
    });
  });

  it('rejects NGO/admin accounts with INVALID_CREDENTIALS', async () => {
    const { rows } = await pool.query(
      `INSERT INTO accounts (email, password_hash, role) VALUES ('boss@cipher.pk', $1, 'admin') RETURNING id`,
      [await require('bcryptjs').hash('Admin@1234', 4)],
    );
    const res = await login({ email: 'boss@cipher.pk', password: 'Admin@1234' }).expect(401);
    expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
    await pool.query('DELETE FROM accounts WHERE id = $1', [rows[0].id]);
  });

  it('returns 403 ACCOUNT_DISABLED for a disabled account with the right password', async () => {
    await pool.query(`UPDATE accounts SET status = 'disabled' WHERE id = $1`, [DEMO_USER.id]);
    try {
      const res = await login({ email: DEMO_USER.email, password: DEMO_USER.password }).expect(403);
      expect(res.body.error.code).toBe('ACCOUNT_DISABLED');
      // Wrong password on a disabled account still says INVALID_CREDENTIALS.
      const wrong = await login({ email: DEMO_USER.email, password: 'Wrong@1234' }).expect(401);
      expect(wrong.body.error.code).toBe('INVALID_CREDENTIALS');
    } finally {
      await pool.query(`UPDATE accounts SET status = 'active' WHERE id = $1`, [DEMO_USER.id]);
    }
  });

  it('returns 400 VALIDATION_ERROR with fields for missing/invalid input', async () => {
    const res = await login({ email: 'not-an-email' }).expect(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.fields).toEqual({
      email: 'Enter a valid email address',
      password: 'Password is required',
    });
  });

  it('never rate-limits successful logins (e.g. a login after every app restart)', async () => {
    const user = registerBody();
    await register(user).expect(201);
    setRateLimitInTests(true);
    try {
      for (let i = 0; i < 8; i += 1) {
        await login({ email: user.email, password: user.password }).expect(200);
      }
    } finally {
      setRateLimitInTests(false);
    }
  });

  it('after 5 failed attempts even the right password gets 429 until the window passes', async () => {
    const user = registerBody();
    await register(user).expect(201);
    setRateLimitInTests(true);
    try {
      await login({ email: user.email, password: user.password }).expect(200); // does not count
      for (let i = 0; i < 5; i += 1) {
        await login({ email: user.email, password: 'Wrong@1234' }).expect(401);
      }
      const blocked = await login({ email: user.email, password: user.password }).expect(429);
      expect(blocked.body.error.code).toBe('TOO_MANY_REQUESTS');
    } finally {
      setRateLimitInTests(false);
    }
  });

  it('rate-limits to 5 attempts per 15 min per IP + email (429 TOO_MANY_REQUESTS)', async () => {
    setRateLimitInTests(true);
    try {
      const email = 'ratelimit@cipher.pk';
      for (let i = 0; i < 5; i += 1) {
        await login({ email, password: 'Wrong@1234' }).expect(401);
      }
      const res = await login({ email, password: 'Wrong@1234' }).expect(429);
      expect(res.body).toEqual({
        success: false,
        error: { code: 'TOO_MANY_REQUESTS', message: expect.any(String) },
      });
      // A different email from the same IP is counted separately.
      await login({ email: 'other@cipher.pk', password: 'Wrong@1234' }).expect(401);
    } finally {
      setRateLimitInTests(false);
    }
  });
});

// ---------------------------------------------------------------- A2 check-email
describe('A2 POST /api/v1/auth/check-email', () => {
  it('returns available: false for a registered email (case-insensitive)', async () => {
    const res = await checkEmail({ email: ' Ayesha@CIPHER.pk ' }).expect(200);
    expect(res.body).toEqual({ success: true, data: { available: false } });
  });

  it('returns available: true for a new email', async () => {
    const res = await checkEmail({ email: 'sara@example.com' }).expect(200);
    expect(res.body).toEqual({ success: true, data: { available: true } });
  });

  it('returns 400 VALIDATION_ERROR for an invalid email', async () => {
    const res = await checkEmail({ email: 'nope' }).expect(400);
    expect(res.body.error).toEqual({
      code: 'VALIDATION_ERROR',
      message: 'Enter a valid email address',
      fields: { email: 'Enter a valid email address' },
    });
  });
});

// ---------------------------------------------------------------- A3 register
describe('A3 POST /api/v1/auth/register', () => {
  it('creates the account and every related row in one go, returns 201 { user, tokens }', async () => {
    const body = registerBody({ email: '  Sara.New@Example.COM ', fullName: '  Sara Ahmed  ' });
    const res = await register(body).expect(201);

    expect(res.body.success).toBe(true);
    const { user, tokens } = res.body.data;
    expect(Object.keys(user)).toEqual(USER_KEYS);
    expect(user).toMatchObject({
      fullName: 'Sara Ahmed',
      age: 22,
      email: 'sara.new@example.com',
      gender: 'Female',
      nationality: 'Pakistani',
      province: 'Sindh',
      city: 'Karachi',
      address: 'Flat 5, Block 13-D, Gulshan-e-Iqbal',
      cnic: null,
      isVerified: false,
      faceEnrolled: false,
    });
    expect(user.createdAt).toMatch(ISO_Z);
    expect(expectTokens(tokens).sub).toBe(user.id);

    const id = user.id;
    const one = async (sql) => (await pool.query(sql, [id])).rows;
    expect(await one('SELECT role, status, is_verified FROM accounts WHERE id = $1')).toEqual([
      { role: 'user', status: 'active', is_verified: false },
    ]);
    expect(await one('SELECT slot, name, phone, relationship FROM emergency_contacts WHERE user_id = $1 ORDER BY slot')).toEqual([
      { slot: 1, name: 'Hina Ahmed', phone: '+923001234567', relationship: 'Mother' },
      { slot: 2, name: 'Bilal Ahmed', phone: '+923019876543', relationship: 'Brother' },
    ]);
    expect(await one('SELECT camera, microphone, helpline_sharing FROM user_permissions WHERE user_id = $1')).toEqual([
      { camera: true, microphone: true, helpline_sharing: false },
    ]);
    expect(await one('SELECT balance FROM wallets WHERE user_id = $1')).toEqual([{ balance: '0.00' }]);
    expect(await one('SELECT status, plan_id FROM subscriptions WHERE user_id = $1')).toEqual([
      { status: 'none', plan_id: null },
    ]);
    expect(await one('SELECT token_hash FROM refresh_tokens WHERE account_id = $1')).toEqual([
      { token_hash: sha256(tokens.refreshToken) },
    ]);
    const pw = await one('SELECT password_hash FROM accounts WHERE id = $1');
    expect(require('bcryptjs').getRounds(pw[0].password_hash)).toBe(12);

    // The new user can log in straight away.
    await login({ email: 'sara.new@example.com', password: 'Strong@123' }).expect(200);
  });

  it('accepts a valid CNIC and treats an empty CNIC as null', async () => {
    const withCnic = await register(registerBody({ cnic: '42101-7654321-9' })).expect(201);
    expect(withCnic.body.data.user.cnic).toBe('42101-7654321-9');
    const empty = await register(registerBody({ cnic: '' })).expect(201);
    expect(empty.body.data.user.cnic).toBeNull();
  });

  it('returns 409 EMAIL_TAKEN with fields.email for an existing email (any case)', async () => {
    const res = await register(registerBody({ email: 'AYESHA@cipher.pk' })).expect(409);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('EMAIL_TAKEN');
    expect(res.body.error.fields).toEqual({ email: expect.any(String) });
  });

  it.each([
    ['one contact', (c) => [c[0]]],
    ['three contacts', (c) => [c[0], c[1], { ...c[1], slot: 2, phone: '+923331112223' }]],
    ['no contacts', () => []],
    ['two contacts in the same slot', (c) => [c[0], { ...c[1], slot: 1 }]],
  ])('returns 422 CONTACTS_COUNT for %s', async (_, change) => {
    const base = registerBody();
    const res = await register({ ...base, emergencyContacts: change(base.emergencyContacts) }).expect(422);
    expect(res.body.error).toEqual({
      code: 'CONTACTS_COUNT',
      message: 'Exactly two emergency contacts are required.',
    });
  });

  it('returns 422 CONTACTS_COUNT for duplicate contact phones', async () => {
    const base = registerBody();
    const [c1, c2] = base.emergencyContacts;
    const res = await register({ ...base, emergencyContacts: [c1, { ...c2, phone: c1.phone }] }).expect(422);
    expect(res.body.error.code).toBe('CONTACTS_COUNT');
  });

  it('creates nothing when the request is rejected', async () => {
    const body = registerBody();
    await register({ ...body, emergencyContacts: [body.emergencyContacts[0]] }).expect(422);
    const { rowCount } = await pool.query('SELECT 1 FROM accounts WHERE email = $1', [body.email]);
    expect(rowCount).toBe(0);
  });

  it('returns 400 VALIDATION_ERROR with fields keyed by request field names', async () => {
    const base = registerBody();
    const res = await register({
      ...base,
      fullName: 'Al',
      age: 12,
      email: 'bad',
      gender: 'Woman',
      password: 'weakpass',
      province: 'Lahore',
      city: ' ',
      address: 'abc',
      cnic: '123',
      emergencyContacts: [
        { ...base.emergencyContacts[0], phone: '03001234567' },
        { ...base.emergencyContacts[1], relationship: 'Cousin' },
      ],
      permissions: { camera: true, microphone: 'yes', helplineSharing: false },
      faceEnrolled: undefined,
    }).expect(400);

    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(Object.keys(res.body.error.fields).sort()).toEqual([
      'address', 'age', 'city', 'cnic', 'email',
      'emergencyContacts.0.phone', 'emergencyContacts.1.relationship',
      'faceEnrolled', 'fullName', 'gender', 'password', 'permissions.microphone', 'province',
    ]);
    expect(res.body.error.fields.email).toBe('Enter a valid email address');
    expect(res.body.error.fields.age).toBe('You must be at least 13 years old');
    expect(res.body.error.fields.faceEnrolled).toBe('Face enrolment is required');
  });

  it('returns 400 VALIDATION_ERROR for a duplicate CNIC (field error, nothing created)', async () => {
    const body = registerBody({ cnic: DEMO_USER.profile.cnic });
    const res = await register(body).expect(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.fields).toEqual({ cnic: expect.any(String) });
    const { rowCount } = await pool.query('SELECT 1 FROM accounts WHERE email = $1', [body.email]);
    expect(rowCount).toBe(0);
  });
});
