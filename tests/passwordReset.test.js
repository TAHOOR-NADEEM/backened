'use strict';

const crypto = require('node:crypto');
const request = require('supertest');
const app = require('../src/app');
const config = require('../src/config');
const { pool } = require('../src/db');
const { getOutbox, clearOutbox } = require('../src/services/email.service');
const { setRateLimitInTests } = require('../src/middleware/rateLimit');
const { resetPageUrl } = require('../src/utils/resetPageUrl');
const { setResendGapForTests } = require('../src/services/passwordReset.service');
const { seedDemo, registerBody, DEMO_USER } = require('./helpers/fixtures');

const FORGOT_MESSAGE = 'If an account exists for this email, a reset link has been sent.';
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');

const forgot = (body) => request(app).post('/api/v1/auth/forgot-password').send(body);
const validateLink = (token) =>
  request(app).get('/api/v1/auth/reset-password/validate').query(token === undefined ? {} : { token });
const reset = (body) => request(app).post('/api/v1/auth/reset-password').send(body);
const login = (email, password) => request(app).post('/api/v1/auth/login').send({ email, password });
const refresh = (refreshToken) => request(app).post('/api/v1/auth/refresh').send({ refreshToken });

/** Register a fresh app user; returns { email, password, tokens }. */
async function newUser() {
  const body = registerBody();
  const res = await request(app).post('/api/v1/auth/register').send(body).expect(201);
  return { email: body.email, password: body.password, tokens: res.body.data.tokens, id: res.body.data.user.id };
}

/** Request a reset link and pull the raw token out of the emailed link. */
async function requestToken(email, client = 'mobile') {
  clearOutbox();
  await forgot({ email, client }).expect(200);
  const mail = getOutbox().find((m) => m.to === email);
  if (!mail) throw new Error(`no reset email sent to ${email}`);
  const link = mail.text.match(/https?:\/\/\S+/)[0];
  return { token: new URL(link).searchParams.get('token'), link, mail };
}

const expectError = (res, status, code) => {
  expect(res.status).toBe(status);
  expect(res.body).toEqual({ success: false, error: { code, message: expect.any(String) } });
};

beforeAll(async () => {
  await seedDemo();
});

beforeEach(() => clearOutbox());

// ---------------------------------------------------------------- A4 forgot-password
describe('A4 POST /api/v1/auth/forgot-password', () => {
  it('returns 200 with the same message for an unknown email and sends nothing', async () => {
    const res = await forgot({ email: 'nobody@cipher.pk', client: 'mobile' }).expect(200);
    expect(res.body).toEqual({ success: true, data: { message: FORGOT_MESSAGE } });
    expect(getOutbox()).toHaveLength(0);
  });

  it('returns the same 200 for a real account and emails the app reset page ?token=<raw>', async () => {
    const res = await forgot({ email: '  AYESHA@cipher.pk ', client: 'mobile' }).expect(200);
    expect(res.body).toEqual({ success: true, data: { message: FORGOT_MESSAGE } });

    const mails = getOutbox();
    expect(mails).toHaveLength(1);
    expect(mails[0].to).toBe(DEMO_USER.email);
    const link = mails[0].text.match(/https?:\/\/\S+/)[0];
    const page = resetPageUrl({ audience: 'app' }); // APP_RESET_URL, or this PC's LAN IP when it is 'auto'
    expect(link.startsWith(`${page}?token=`)).toBe(true);
    const raw = new URL(link).searchParams.get('token');
    expect(raw).toMatch(/^[0-9a-f]{64}$/); // 32 random bytes
    expect(mails[0].html).toContain(`href="${page}?token=${raw}"`);
    expect(mails[0].from).toBe(config.email.from);

    // Only the hash is stored, with a 30-minute expiry.
    const { rows } = await pool.query(
      `SELECT token_hash, round(extract(epoch FROM expires_at - created_at) / 60) AS minutes
         FROM password_reset_tokens WHERE token_hash = $1`,
      [sha256(raw)],
    );
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].minutes)).toBe(30);
    const plain = await pool.query('SELECT 1 FROM password_reset_tokens WHERE token_hash = $1', [raw]);
    expect(plain.rowCount).toBe(0);
  });

  it('words the email by client', async () => {
    const mobile = (await requestToken(DEMO_USER.email, 'mobile')).mail.text;
    const web = (await requestToken(DEMO_USER.email, 'web')).mail.text;
    expect(mobile).toMatch(/Cipher app/);
    expect(web).toMatch(/Cipher portal/);
  });

  it('keeps only the newest unused token valid', async () => {
    const first = (await requestToken(DEMO_USER.email)).token;
    const second = (await requestToken(DEMO_USER.email)).token;
    expectError(await validateLink(first), 400, 'RESET_TOKEN_INVALID');
    await validateLink(second).expect(200);
  });

  describe('repeat requests within 60 seconds (double taps)', () => {
    beforeEach(() => setResendGapForTests(60));
    afterEach(() => setResendGapForTests(0));

    const tokenRows = async (email) =>
      (
        await pool.query(
          `SELECT p.used_at FROM password_reset_tokens p JOIN accounts a ON a.id = p.account_id
            WHERE a.email = $1 ORDER BY p.created_at`,
          [email],
        )
      ).rows;

    it('keeps the emailed link valid and sends no second email', async () => {
      const user = await newUser();
      const { token } = await requestToken(user.email);
      clearOutbox();
      const again = await forgot({ email: user.email, client: 'mobile' }).expect(200);
      expect(again.body).toEqual({ success: true, data: { message: FORGOT_MESSAGE } });
      await forgot({ email: user.email, client: 'mobile' }).expect(200);
      expect(getOutbox()).toHaveLength(0);
      await validateLink(token).expect(200);
      expect(await tokenRows(user.email)).toHaveLength(1);
    });

    it('two simultaneous requests create one link', async () => {
      const user = await newUser();
      await Promise.all([
        forgot({ email: user.email, client: 'mobile' }).expect(200),
        forgot({ email: user.email, client: 'mobile' }).expect(200),
      ]);
      expect(await tokenRows(user.email)).toHaveLength(1);
      expect(getOutbox().filter((m) => m.to === user.email)).toHaveLength(1);
    });

    it('sends a new link once the previous one is older than 60 seconds', async () => {
      const user = await newUser();
      const first = (await requestToken(user.email)).token;
      await pool.query(
        `UPDATE password_reset_tokens SET created_at = now() - interval '61 seconds' WHERE token_hash = $1`,
        [sha256(first)],
      );
      const second = (await requestToken(user.email)).token;
      expectError(await validateLink(first), 400, 'RESET_TOKEN_INVALID');
      await validateLink(second).expect(200);
    });

    it('sends a new link at once when the previous one was already used', async () => {
      const user = await newUser();
      const first = (await requestToken(user.email)).token;
      await reset({ token: first, newPassword: 'Brand@New99' }).expect(200);
      const second = (await requestToken(user.email)).token;
      await validateLink(second).expect(200);
    });
  });

  it('defaults client to mobile and validates the email', async () => {
    await forgot({ email: DEMO_USER.email }).expect(200);
    const res = await forgot({ email: 'not-an-email', client: 'mobile' }).expect(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.fields).toEqual({ email: 'Enter a valid email address' });
    const badClient = await forgot({ email: DEMO_USER.email, client: 'desktop' }).expect(400);
    expect(badClient.body.error.fields).toEqual({ client: expect.any(String) });
  });

  it('sends nothing for a disabled account but answers the same', async () => {
    const user = await newUser();
    await pool.query(`UPDATE accounts SET status = 'disabled' WHERE id = $1`, [user.id]);
    clearOutbox();
    const res = await forgot({ email: user.email, client: 'mobile' }).expect(200);
    expect(res.body.data.message).toBe(FORGOT_MESSAGE);
    expect(getOutbox()).toHaveLength(0);
  });

  it('is rate-limited like login (6th request -> 429)', async () => {
    setRateLimitInTests(true);
    try {
      const email = 'flood@cipher.pk';
      for (let i = 0; i < 5; i += 1) await forgot({ email, client: 'mobile' }).expect(200);
      expectError(await forgot({ email, client: 'mobile' }), 429, 'TOO_MANY_REQUESTS');
    } finally {
      setRateLimitInTests(false);
    }
  });
  it('picks the page by role: app users get the app page, NGO / admin accounts the portal page', async () => {
    const insert = (email, role) =>
      pool.query(
        `INSERT INTO accounts (email, password_hash, role, status, is_verified)
         VALUES ($1, 'x', $2, 'active', TRUE)`,
        [email, role],
      );
    const ngo = `ngo.reset.${Date.now()}@example.org`;
    const admin = `admin.reset.${Date.now()}@cipher.pk`;
    await insert(ngo, 'ngo');
    await insert(admin, 'admin');
    const linkFor = (to) => getOutbox().find((m) => m.to === to).text.match(/https?:\/\/\S+/)[0];

    clearOutbox();
    // Even when asked from the app (client mobile), an NGO / admin goes to the portal ...
    await forgot({ email: ngo, client: 'mobile' }).expect(200);
    await request(app).post('/api/v1/web/auth/forgot-password').send({ email: admin }).expect(200);
    // ... and an app user asking from the portal still gets the page that opens on the phone.
    await request(app).post('/api/v1/web/auth/forgot-password').send({ email: DEMO_USER.email }).expect(200);

    const web = resetPageUrl({ audience: 'web' });
    expect(linkFor(ngo).startsWith(`${web}?token=`)).toBe(true);
    expect(linkFor(admin).startsWith(`${web}?token=`)).toBe(true);
    expect(linkFor(DEMO_USER.email).startsWith(`${resetPageUrl({ audience: 'app' })}?token=`)).toBe(true);
  });
});

// ---------------------------------------------------------------- A5 validate
describe('A5 GET /api/v1/auth/reset-password/validate', () => {
  it('returns valid, the masked email and the account type', async () => {
    const { token } = await requestToken(DEMO_USER.email);
    const res = await validateLink(token).expect(200);
    expect(res.body).toEqual({
      success: true,
      data: { valid: true, email: 'a***@cipher.pk', accountType: 'user' },
    });
  });

  it('reports accountType admin for an admin account', async () => {
    await pool.query(
      `INSERT INTO accounts (email, password_hash, role) VALUES ('root@cipher.pk', 'x', 'admin')`,
    );
    const { token } = await requestToken('root@cipher.pk', 'web');
    const res = await validateLink(token).expect(200);
    expect(res.body.data).toEqual({ valid: true, email: 'r***@cipher.pk', accountType: 'admin' });
  });

  it.each([
    ['unknown', crypto.randomBytes(32).toString('hex')],
    ['missing', undefined],
    ['empty', ''],
  ])('returns 400 RESET_TOKEN_INVALID for a %s token', async (_, token) => {
    expectError(await validateLink(token), 400, 'RESET_TOKEN_INVALID');
  });
});

// ---------------------------------------------------------------- A6 reset
describe('A6 POST /api/v1/auth/reset-password', () => {
  it('sets the new password; the old one stops working', async () => {
    const user = await newUser();
    const { token } = await requestToken(user.email);

    const res = await reset({ token, newPassword: 'Brand@New99' }).expect(200);
    expect(res.body).toEqual({
      success: true,
      data: { message: 'Password updated. Please log in again.', accountType: 'user' },
    });

    expectError(await login(user.email, user.password), 401, 'INVALID_CREDENTIALS');
    await login(user.email, 'Brand@New99').expect(200);

    const { rows } = await pool.query('SELECT password_hash FROM accounts WHERE id = $1', [user.id]);
    expect(require('bcryptjs').getRounds(rows[0].password_hash)).toBe(12);
  });

  it('revokes ALL refresh tokens of the account (every device)', async () => {
    const user = await newUser(); // session 1 (from register)
    const phone2 = (await login(user.email, user.password).expect(200)).body.data.tokens; // session 2
    const { token } = await requestToken(user.email);

    await reset({ token, newPassword: 'Brand@New99' }).expect(200);

    const { rows } = await pool.query(
      'SELECT count(*) FILTER (WHERE revoked_at IS NULL)::int AS live, count(*)::int AS total FROM refresh_tokens WHERE account_id = $1',
      [user.id],
    );
    expect(rows[0]).toEqual({ live: 0, total: 2 });
    expect((await refresh(user.tokens.refreshToken)).status).toBe(401);
    expect((await refresh(phone2.refreshToken)).status).toBe(401);
  });

  it('rejects a used token (A5 and A6) with RESET_TOKEN_INVALID', async () => {
    const user = await newUser();
    const { token } = await requestToken(user.email);
    await reset({ token, newPassword: 'Brand@New99' }).expect(200);

    expectError(await reset({ token, newPassword: 'Another@New1' }), 400, 'RESET_TOKEN_INVALID');
    expectError(await validateLink(token), 400, 'RESET_TOKEN_INVALID');
    await login(user.email, 'Brand@New99').expect(200); // second attempt changed nothing
  });

  it('rejects an expired token (A5 and A6) with RESET_TOKEN_EXPIRED', async () => {
    const user = await newUser();
    const { token } = await requestToken(user.email);
    await pool.query(
      `UPDATE password_reset_tokens SET expires_at = now() - interval '1 second' WHERE token_hash = $1`,
      [sha256(token)],
    );
    expectError(await validateLink(token), 400, 'RESET_TOKEN_EXPIRED');
    expectError(await reset({ token, newPassword: 'Brand@New99' }), 400, 'RESET_TOKEN_EXPIRED');
    await login(user.email, user.password).expect(200); // unchanged
  });

  it('rejects an unknown token with RESET_TOKEN_INVALID', async () => {
    expectError(
      await reset({ token: crypto.randomBytes(32).toString('hex'), newPassword: 'Brand@New99' }),
      400,
      'RESET_TOKEN_INVALID',
    );
  });

  it.each([
    ['too short', 'Ab@1'],
    ['no uppercase', 'weak@pass1'],
    ['no symbol', 'Weakpass1'],
    ['no digit', 'Weak@pass'],
  ])('rejects a weak password (%s) with fields.newPassword and keeps the link usable', async (_, pw) => {
    const user = await newUser();
    const { token } = await requestToken(user.email);

    const res = await reset({ token, newPassword: pw }).expect(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.fields).toEqual({ newPassword: expect.stringMatching(/at least 8 characters/) });

    await validateLink(token).expect(200); // not consumed
    await login(user.email, user.password).expect(200);
  });

  it('returns fields.newPassword when the password is missing', async () => {
    const res = await reset({ token: 'abc' }).expect(400);
    expect(res.body.error.fields).toEqual({ newPassword: 'Password is required' });
  });

  it('lets only one of two parallel submits of the same link succeed', async () => {
    const user = await newUser();
    const { token } = await requestToken(user.email);
    const results = await Promise.all([
      reset({ token, newPassword: 'First@Pass1' }),
      reset({ token, newPassword: 'Second@Pass2' }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
  });
});

// ---------------------------------------------------------------- temporary page
describe('GET /reset-password (temporary page)', () => {
  it('serves the HTML page and its script', async () => {
    const page = await request(app).get('/reset-password?token=abc').expect(200);
    expect(page.headers['content-type']).toMatch(/text\/html/);
    expect(page.headers['cache-control']).toBe('no-store');
    expect(page.text).toContain('<script src="/reset-password/app.js"></script>');
    expect(page.text).toContain(`data-login-url="${new URL('/login', config.webOrigin)}"`);
    expect(page.text).not.toContain('{{WEB_LOGIN_URL}}');

    const js = await request(app).get('/reset-password/app.js').expect(200);
    expect(js.headers['content-type']).toMatch(/javascript/);
    expect(js.text).toContain('/reset-password/validate');
  });

  it('works over plain http on a LAN IP outside production (no https upgrade, no HSTS)', async () => {
    // A phone opens http://<PC IP>:5000/reset-password. With upgrade-insecure-requests the
    // browser would load app.js and call the API over https, and the form would do nothing.
    const page = await request(app).get('/reset-password').set('Host', '10.100.4.133:5000').expect(200);
    expect(page.headers['content-security-policy']).not.toMatch(/upgrade-insecure-requests/);
    expect(page.headers['content-security-policy']).toMatch(/script-src 'self'/); // CSP still on
    expect(page.headers['strict-transport-security']).toBeUndefined();
  });

  it('production keeps upgrade-insecure-requests and HSTS', async () => {
    const saved = {
      NODE_ENV: process.env.NODE_ENV,
      APP_RESET_URL: process.env.APP_RESET_URL,
      WEB_RESET_URL: process.env.WEB_RESET_URL,
    };
    let prodApp;
    try {
      process.env.NODE_ENV = 'production';
      // Production needs real URLs (auto, as a dev .env may say, is refused).
      process.env.APP_RESET_URL = 'https://api.cipher.pk/reset-password';
      process.env.WEB_RESET_URL = 'https://portal.cipher.pk/reset-password';
      jest.isolateModules(() => {
        prodApp = require('../src/app');
      });
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    const page = await request(prodApp).get('/reset-password').expect(200);
    expect(page.headers['content-security-policy']).toMatch(/upgrade-insecure-requests/);
    expect(page.headers['strict-transport-security']).toMatch(/max-age=/);
  });
});
