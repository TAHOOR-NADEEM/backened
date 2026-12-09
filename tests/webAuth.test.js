'use strict';

const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const path = require('node:path');
const request = require('supertest');
const app = require('../src/app');
const config = require('../src/config');
const { pool } = require('../src/db');
const { signAccessToken, createRefreshToken } = require('../src/services/token.service');
const { setRateLimitInTests } = require('../src/middleware/rateLimit');
const { getOutbox, clearOutbox } = require('../src/services/email.service');
const { seedDemo, ngoVerificationTokenFor, DEMO_USER, ISO_Z } = require('./helpers/fixtures');

const WEB = '/api/v1/web';
const WEB_ORIGIN = 'http://localhost:5173';
const ACCOUNT_KEYS = ['id', 'role', 'name', 'email', 'status', 'organization', 'createdAt', 'lastLoginAt'];
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');

let counter = 0;
/**
 * A valid W2 body; override any field. Gets an emailVerificationToken for its email (as
 * verify-otp would issue it) unless the overrides set emailVerificationToken.
 */
function ngoBody(overrides = {}) {
  counter += 1;
  const body = {
    contactPersonName: 'Fatima Malik',
    email: `contact${counter}.${Date.now()}@safehaven.org.pk`,
    password: 'Strong@123',
    organizationName: 'Safe Haven Foundation',
    registrationNumber: `NGO-LHR-2019-${String(counter).padStart(4, '0')}-${Date.now() % 100000}`,
    phone: '+924235761234',
    city: 'Lahore',
    province: 'Punjab',
    address: '21-A, Model Town',
    website: 'https://safehaven.org.pk',
    // portal sign-up details (migration 003)
    organizationType: 'NGO',
    yearEstablished: 2019,
    contactPersonDesignation: 'Director',
    helplineNumber: '0800-12345',
    is24x7: false,
    operatingHours: 'Mon-Sat 9am-5pm',
    languages: ['URDU', 'ENGLISH'],
    services: ['LEGAL_AID', 'SHELTER'],
    postalCode: '54000',
    coverageAreas: 'Lahore, Kasur',
    acceptTerms: true,
    confirmAccuracy: true,
    consentConfidentiality: true,
    ...overrides,
  };
  if (!('emailVerificationToken' in overrides) && typeof body.email === 'string') {
    body.emailVerificationToken = ngoVerificationTokenFor(body.email);
  }
  return body;
}

/** The organization object W1/W2/W4/W6 return for ngoBody() defaults. */
const expectedOrganization = (body) => ({
  name: 'Safe Haven Foundation',
  registrationNumber: body.registrationNumber,
  phone: '+924235761234',
  city: 'Lahore',
  province: 'Punjab',
  address: '21-A, Model Town',
  website: 'https://safehaven.org.pk',
  organizationType: 'NGO',
  yearEstablished: 2019,
  contactPersonDesignation: 'Director',
  helplineNumber: '080012345',
  is24x7: false,
  operatingHours: 'Mon-Sat 9am-5pm',
  languages: ['URDU', 'ENGLISH'],
  services: ['LEGAL_AID', 'SHELTER'],
  postalCode: '54000',
  coverageAreas: 'Lahore, Kasur',
  hasCertificate: false,
  approvedAt: null,
});
const adminBody = (overrides = {}) => ({
  name: 'Usman Tariq',
  email: `admin${++counter}.${Date.now()}@cipher.pk`,
  password: 'Strong@123',
  inviteCode: config.adminInviteCode,
  ...overrides,
});

/** The cipher_rt Set-Cookie header of a response (or undefined). */
const rtCookie = (res) => (res.headers['set-cookie'] || []).find((c) => c.startsWith('cipher_rt='));
const rtValue = (res) => rtCookie(res)?.split(';')[0].slice('cipher_rt='.length);

function expectSessionCookie(res) {
  const cookie = rtCookie(res);
  expect(cookie).toBeDefined();
  expect(rtValue(res)).toMatch(/^[0-9a-f]{128}$/);
  expect(cookie).toMatch(/; Max-Age=604800/);
  expect(cookie).toMatch(/; Path=\/api\/v1\/web\/auth/);
  expect(cookie).toMatch(/; HttpOnly/);
  expect(cookie).toMatch(/; SameSite=Strict/);
  expect(cookie).not.toMatch(/; Secure/); // only in production (see refreshCookie.js)
}
const expectCookieCleared = (res) => expect(rtCookie(res)).toMatch(/^cipher_rt=;.*Max-Age=0/);

function expectWebTokens(body) {
  expect(Object.keys(body.data.tokens).sort()).toEqual(['accessToken', 'accessTokenExpiresIn']);
  expect(body.data.tokens.accessTokenExpiresIn).toBe(900);
}

const expectError = (res, status, code) => {
  expect(res.status).toBe(status);
  expect(res.body.success).toBe(false);
  expect(res.body.error.code).toBe(code);
};

const refreshWith = (agent) => agent.post(`${WEB}/auth/refresh`).set('X-Client', 'cipher-web');
const refreshWithCookie = (value) =>
  request(app).post(`${WEB}/auth/refresh`).set('X-Client', 'cipher-web').set('Cookie', `cipher_rt=${value}`);

beforeAll(async () => {
  await seedDemo();
});

// ---------------------------------------------------------------- full NGO flow
describe('NGO: signup -> me -> refresh -> logout (cookie agent)', () => {
  const agent = request.agent(app);
  const body = ngoBody();
  let accessToken;
  let firstCookie;
  let account;

  it('W2 creates the NGO as pending_approval, logs it in and sets the refresh cookie', async () => {
    const res = await agent.post(`${WEB}/auth/ngo/signup`).send(body).expect(201);
    expect(Object.keys(res.body.data)).toEqual(['account', 'tokens']);
    expectWebTokens(res.body);
    expectSessionCookie(res);
    firstCookie = rtValue(res);
    expect(JSON.stringify(res.body)).not.toContain(firstCookie); // never in the JSON body

    account = res.body.data.account;
    expect(Object.keys(account)).toEqual(ACCOUNT_KEYS);
    expect(account).toEqual({
      id: expect.any(String),
      role: 'ngo',
      name: 'Fatima Malik',
      email: body.email.toLowerCase(),
      status: 'pending_approval',
      organization: expectedOrganization(body),
      createdAt: expect.stringMatching(ISO_Z),
      lastLoginAt: expect.stringMatching(ISO_Z),
    });
    accessToken = res.body.data.tokens.accessToken;
    const { rows: [profile] } = await pool.query('SELECT terms_accepted_at FROM ngo_profiles WHERE account_id = $1', [account.id]);
    expect(profile.terms_accepted_at).toBeInstanceOf(Date);

    const { rows: [rt] } = await pool.query(
      `SELECT client, round(extract(epoch FROM expires_at - created_at) / 86400) AS days
         FROM refresh_tokens WHERE token_hash = $1`,
      [sha256(firstCookie)],
    );
    expect(rt).toEqual({ client: 'web', days: '7' });
  });

  it('W6 returns { account, welcome } showing the pending registration', async () => {
    const res = await request(app).get(`${WEB}/me`).set('Authorization', `Bearer ${accessToken}`).expect(200);
    expect(res.body.data).toEqual({
      account,
      welcome: {
        title: 'Welcome, Fatima',
        subtitle: 'Safe Haven Foundation · Registration pending approval',
        lastLoginAt: null, // first session: no previous login
      },
    });
  });

  it('W4 rotates: new access token, account, new cookie; no refresh token in JSON', async () => {
    const res = await refreshWith(agent).expect(200);
    expect(Object.keys(res.body.data)).toEqual(['tokens', 'account']);
    expectWebTokens(res.body);
    expect(res.body.data.account).toEqual(account);
    expectSessionCookie(res);
    expect(rtValue(res)).not.toBe(firstCookie);
    expect(JSON.stringify(res.body)).not.toContain(rtValue(res));

    // The agent sends the new cookie automatically; it keeps working.
    await refreshWith(agent).expect(200);
  });

  it('W5 revokes the family, clears the cookie, then refresh fails', async () => {
    const res = await agent.post(`${WEB}/auth/logout`).expect(200);
    expect(res.body).toEqual({ success: true, data: null });
    expectCookieCleared(res);

    const { rows } = await pool.query(
      'SELECT count(*) FILTER (WHERE revoked_at IS NULL)::int AS live FROM refresh_tokens WHERE account_id = $1',
      [account.id],
    );
    expect(rows[0].live).toBe(0);

    const after = await refreshWith(agent);
    expectError(after, 401, 'REFRESH_TOKEN_INVALID'); // cookie is gone
    expectCookieCleared(after);
  });

  it('W1 logs in again; welcome.lastLoginAt is the previous login', async () => {
    const res = await request(app).post(`${WEB}/auth/login`).send({ email: body.email, password: body.password }).expect(200);
    expect(Object.keys(res.body.data)).toEqual(['account', 'tokens']);
    expectWebTokens(res.body);
    expectSessionCookie(res);
    expect(Date.parse(res.body.data.account.lastLoginAt)).toBeGreaterThanOrEqual(Date.parse(account.lastLoginAt));

    const me = await request(app).get(`${WEB}/me`).set('Authorization', `Bearer ${res.body.data.tokens.accessToken}`);
    expect(me.body.data.welcome.lastLoginAt).toMatch(ISO_Z);
    expect(Date.parse(me.body.data.welcome.lastLoginAt)).toBeLessThanOrEqual(Date.parse(res.body.data.account.lastLoginAt));
  });
});

// ---------------------------------------------------------------- reuse detection
describe('W4 refresh token reuse detection via cookie', () => {
  it('reusing an old cookie returns REFRESH_TOKEN_REUSED, kills the family and clears the cookie', async () => {
    const agent = request.agent(app);
    const signup = await agent.post(`${WEB}/auth/ngo/signup`).send(ngoBody()).expect(201);
    const oldCookie = rtValue(signup);
    await refreshWith(agent).expect(200); // agent now holds the newer cookie

    const reuse = await refreshWithCookie(oldCookie);
    expectError(reuse, 401, 'REFRESH_TOKEN_REUSED');
    expectCookieCleared(reuse);

    // The newest token of the family is dead as well.
    expectError(await refreshWith(agent), 401, 'REFRESH_TOKEN_REUSED');
  });

  it('requires the X-Client: cipher-web header (403, cookie kept)', async () => {
    const agent = request.agent(app);
    await agent.post(`${WEB}/auth/ngo/signup`).send(ngoBody()).expect(201);
    const res = await agent.post(`${WEB}/auth/refresh`);
    expectError(res, 403, 'FORBIDDEN');
    expect(rtCookie(res)).toBeUndefined();
    expectError(await agent.post(`${WEB}/auth/refresh`).set('X-Client', 'cipher-android'), 403, 'FORBIDDEN');
    await refreshWith(agent).expect(200); // the session is still fine
  });

  it('rejects a missing cookie and a mobile refresh token with REFRESH_TOKEN_INVALID', async () => {
    expectError(await request(app).post(`${WEB}/auth/refresh`).set('X-Client', 'cipher-web'), 401, 'REFRESH_TOKEN_INVALID');
    const mobileToken = await createRefreshToken(pool, { accountId: DEMO_USER.id, client: 'mobile' });
    expectError(await refreshWithCookie(mobileToken), 401, 'REFRESH_TOKEN_INVALID');
  });

  it('returns 401 ACCOUNT_DISABLED for a disabled account and clears the cookie', async () => {
    const agent = request.agent(app);
    const signup = await agent.post(`${WEB}/auth/ngo/signup`).send(ngoBody()).expect(201);
    await pool.query(`UPDATE accounts SET status = 'disabled' WHERE id = $1`, [signup.body.data.account.id]);
    const res = await refreshWith(agent);
    expectError(res, 401, 'ACCOUNT_DISABLED');
    expectCookieCleared(res);
  });

  it('W5 without a cookie still answers 200 and clears it', async () => {
    const res = await request(app).post(`${WEB}/auth/logout`).expect(200);
    expect(res.body).toEqual({ success: true, data: null });
    expectCookieCleared(res);
  });
});

// ---------------------------------------------------------------- W1 rules
describe('W1 POST /web/auth/login', () => {
  const login = (email, password) => request(app).post(`${WEB}/auth/login`).send({ email, password });

  it('blocks an app user with 403 FORBIDDEN "Please use the Cipher mobile app" (no cookie)', async () => {
    const res = await login(DEMO_USER.email, DEMO_USER.password);
    expect(res.status).toBe(403);
    expect(res.body.error).toEqual({ code: 'FORBIDDEN', message: 'Please use the Cipher mobile app' });
    expect(rtCookie(res)).toBeUndefined();
  });

  it('wrong password / unknown email -> 401 INVALID_CREDENTIALS (also for an app user email)', async () => {
    expectError(await login(DEMO_USER.email, 'Wrong@1234'), 401, 'INVALID_CREDENTIALS');
    expectError(await login('nobody@cipher.pk', 'Wrong@1234'), 401, 'INVALID_CREDENTIALS');
  });

  it('a pending NGO can log in (dashboard shows pending); after approval it is active', async () => {
    const body = ngoBody();
    const signup = await request(app).post(`${WEB}/auth/ngo/signup`).send(body).expect(201);
    const id = signup.body.data.account.id;

    const pending = await login(body.email, body.password).expect(200);
    expect(pending.body.data.account.status).toBe('pending_approval');
    expectSessionCookie(pending);

    // Admin approval (phase 2 API; here the same update the ngo:status script does).
    await pool.query(`UPDATE accounts SET status = 'active' WHERE id = $1`, [id]);
    await pool.query('UPDATE ngo_profiles SET approved_at = now() WHERE account_id = $1', [id]);
    const approved = await login(body.email, body.password).expect(200);
    expect(approved.body.data.account.status).toBe('active');
    expect(approved.body.data.account.organization.approvedAt).toMatch(ISO_Z);
    const me = await request(app).get(`${WEB}/me`).set('Authorization', `Bearer ${approved.body.data.tokens.accessToken}`);
    expect(me.body.data.welcome.subtitle).toBe('Safe Haven Foundation · NGO partner');
  });

  it('a pending NGO restores its session with W4', async () => {
    const agent = request.agent(app);
    await agent.post(`${WEB}/auth/ngo/signup`).send(ngoBody()).expect(201);
    const res = await refreshWith(agent).expect(200);
    expect(res.body.data.account.status).toBe('pending_approval');
  });

  it('ACCOUNT_DISABLED (suspended) after a correct password', async () => {
    const body = ngoBody();
    const signup = await request(app).post(`${WEB}/auth/ngo/signup`).send(body).expect(201);
    const id = signup.body.data.account.id;
    await pool.query(`UPDATE accounts SET status = 'disabled' WHERE id = $1`, [id]);
    expectError(await login(body.email, body.password), 403, 'ACCOUNT_DISABLED');
    expectError(await login(body.email, 'Wrong@1234'), 401, 'INVALID_CREDENTIALS');
  });

  it('logs in the seeded-style admin (organization null)', async () => {
    const body = adminBody();
    await request(app).post(`${WEB}/auth/admin/signup`).send(body).expect(201);
    const res = await login(body.email, body.password).expect(200);
    expect(res.body.data.account).toMatchObject({ role: 'admin', name: 'Usman Tariq', organization: null });
  });

  it('does not count successful web logins towards the limit', async () => {
    const body = ngoBody();
    await request(app).post(`${WEB}/auth/ngo/signup`).send(body).expect(201);
    setRateLimitInTests(true);
    try {
      for (let i = 0; i < 7; i += 1) await login(body.email, body.password).expect(200);
    } finally {
      setRateLimitInTests(false);
    }
  });

  it('is rate-limited (6th attempt -> 429)', async () => {
    setRateLimitInTests(true);
    try {
      for (let i = 0; i < 5; i += 1) await login('flood@ngo.pk', 'Wrong@1234').expect(401);
      expectError(await login('flood@ngo.pk', 'Wrong@1234'), 429, 'TOO_MANY_REQUESTS');
    } finally {
      setRateLimitInTests(false);
    }
  });

  it('returns 400 VALIDATION_ERROR with fields', async () => {
    const res = await request(app).post(`${WEB}/auth/login`).send({ email: 'x' });
    expectError(res, 400, 'VALIDATION_ERROR');
    expect(Object.keys(res.body.error.fields).sort()).toEqual(['email', 'password']);
  });
});

// ---------------------------------------------------------------- W2 rules
describe('W2 POST /web/auth/ngo/signup validation', () => {
  const signup = (body) => request(app).post(`${WEB}/auth/ngo/signup`).send(body);

  it('accepts website null / missing', async () => {
    const res = await signup(ngoBody({ website: null })).expect(201);
    expect(res.body.data.account.organization.website).toBeNull();
    const noWebsite = ngoBody();
    delete noWebsite.website;
    expect((await signup(noWebsite).expect(201)).body.data.account.organization.website).toBeNull();
  });

  it('409 EMAIL_TAKEN for any existing account email (also an app user)', async () => {
    const res = await signup(ngoBody({ email: 'AYESHA@cipher.pk' }));
    expectError(res, 409, 'EMAIL_TAKEN');
    expect(res.body.error.fields).toEqual({ email: expect.any(String) });
  });

  it('409 REGISTRATION_NUMBER_TAKEN (case-insensitive), nothing created', async () => {
    const first = ngoBody();
    await signup(first).expect(201);
    const dup = ngoBody({ registrationNumber: first.registrationNumber.toLowerCase() });
    const res = await signup(dup);
    expectError(res, 409, 'REGISTRATION_NUMBER_TAKEN');
    expect(res.body.error.fields).toEqual({ registrationNumber: expect.any(String) });
    const { rowCount } = await pool.query('SELECT 1 FROM accounts WHERE email = $1', [dup.email]);
    expect(rowCount).toBe(0);
  });

  it('400 VALIDATION_ERROR with fields keyed by request names', async () => {
    const res = await signup({
      contactPersonName: 'Al',
      email: 'bad',
      password: 'weak',
      organizationName: 'X',
      registrationNumber: 'AB',
      phone: '042-35761234',
      city: 'L',
      province: 'Texas',
      address: '123',
      website: 'not a url',
    });
    expectError(res, 400, 'VALIDATION_ERROR');
    expect(Object.keys(res.body.error.fields).sort()).toEqual([
      'acceptTerms', 'address', 'city', 'confirmAccuracy', 'consentConfidentiality', 'contactPersonDesignation',
      'contactPersonName', 'email', 'helplineNumber', 'is24x7', 'organizationName', 'organizationType', 'password',
      'phone', 'province', 'registrationNumber', 'services', 'website',
    ]);
  });

  it('validates the portal details: enums, services, consents, year, postal code', async () => {
    const res = await signup(ngoBody({
      organizationType: 'CLUB',
      languages: ['URDU', 'KLINGON'],
      services: [],
      yearEstablished: 1800,
      postalCode: '123',
      helplineNumber: 'call us',
      acceptTerms: false,
    }));
    expectError(res, 400, 'VALIDATION_ERROR');
    expect(Object.keys(res.body.error.fields).sort()).toEqual([
      'acceptTerms', 'helplineNumber', 'languages.1', 'organizationType', 'postalCode', 'services', 'yearEstablished',
    ]);
  });

  it('requires operatingHours unless the helpline is 24/7 (then it is stored as null)', async () => {
    const missing = await signup(ngoBody({ operatingHours: '' }));
    expectError(missing, 400, 'VALIDATION_ERROR');
    expect(missing.body.error.fields).toEqual({ operatingHours: 'Operating hours are required when not 24/7' });

    const allDay = await signup(ngoBody({ is24x7: true, operatingHours: 'ignored' })).expect(201);
    expect(allDay.body.data.account.organization).toMatchObject({ is24x7: true, operatingHours: null });
  });

  it('accepts short-code and 0800 helplines and optional fields left out', async () => {
    const body = ngoBody({ helplineNumber: '1099', languages: undefined, yearEstablished: undefined });
    delete body.postalCode;
    delete body.coverageAreas;
    const res = await signup(body).expect(201);
    expect(res.body.data.account.organization).toMatchObject({
      helplineNumber: '1099', languages: [], yearEstablished: null, postalCode: null, coverageAreas: null,
    });
  });
});

// ---------------------------------------------------------------- W2 multipart + certificate
describe('W2 multipart sign-up with the registration certificate', () => {
  const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n'), crypto.randomBytes(2048)]);
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.randomBytes(512)]);

  /** Send ngoBody() as multipart/form-data, the way the portal's FormData does. */
  function multipartSignup(overrides = {}, file = null, field = 'registrationCertificate') {
    const body = ngoBody(overrides);
    let r = request(app).post(`${WEB}/auth/ngo/signup`);
    for (const [key, value] of Object.entries(body)) {
      if (value === null || value === undefined) continue;
      if (Array.isArray(value)) value.forEach((v) => { r = r.field(key, v); });
      else r = r.field(key, String(value));
    }
    if (file) r = r.attach(field, file.bytes, { filename: file.name, contentType: file.type });
    return { req: r, body };
  }

  const certificatesDir = (accountId) => path.join(config.storage.uploadDir, accountId);

  afterAll(async () => {
    const { rows } = await pool.query('SELECT account_id FROM ngo_profiles WHERE certificate_storage_key IS NOT NULL');
    for (const r of rows) await fsp.rm(certificatesDir(r.account_id), { recursive: true, force: true });
  });

  it('stores the PDF certificate and the form fields (strings, repeated fields, "true")', async () => {
    const { req, body } = multipartSignup({}, { bytes: PDF, name: 'certificate.pdf', type: 'application/pdf' });
    const res = await req.expect(201);
    expectSessionCookie(res);
    expect(res.body.data.account.status).toBe('pending_approval');
    expect(res.body.data.account.organization).toEqual({ ...expectedOrganization(body), hasCertificate: true });

    const { rows: [p] } = await pool.query(
      'SELECT certificate_storage_key, certificate_mime, certificate_size_bytes FROM ngo_profiles WHERE account_id = $1',
      [res.body.data.account.id],
    );
    expect(p.certificate_mime).toBe('application/pdf');
    expect(Number(p.certificate_size_bytes)).toBe(PDF.length);
    const stored = await fsp.readFile(path.join(config.storage.uploadDir, ...p.certificate_storage_key.split('/')));
    expect(stored.equals(PDF)).toBe(true);
  });

  it('accepts a PNG and works without any file', async () => {
    await multipartSignup({}, { bytes: PNG, name: 'cert.png', type: 'image/png' }).req.expect(201);
    const none = await multipartSignup({}).req.expect(201);
    expect(none.body.data.account.organization.hasCertificate).toBe(false);
  });

  it('rejects a file that is not really a PDF/JPG/PNG with 415, creating nothing', async () => {
    const { req, body } = multipartSignup({}, { bytes: Buffer.from('MZ fake exe'), name: 'cert.pdf', type: 'application/pdf' });
    const res = await req;
    expectError(res, 415, 'UNSUPPORTED_TYPE');
    expect(res.body.error.fields).toEqual({ registrationCertificate: 'PDF, JPG or PNG only' });
    const { rowCount } = await pool.query('SELECT 1 FROM accounts WHERE email = $1', [body.email.toLowerCase()]);
    expect(rowCount).toBe(0);
  });

  it('rejects a certificate over 5 MB with 413', async () => {
    const big = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(5 * 1024 * 1024)]);
    const res = await multipartSignup({}, { bytes: big, name: 'big.pdf', type: 'application/pdf' }).req;
    expectError(res, 413, 'FILE_TOO_LARGE');
    expect(res.body.error.fields).toEqual({ registrationCertificate: 'Maximum 5 MB' });
  });

  it('rejects a file in the wrong field', async () => {
    const res = await multipartSignup({}, { bytes: PDF, name: 'c.pdf', type: 'application/pdf' }, 'certificate').req;
    expectError(res, 400, 'VALIDATION_ERROR');
    expect(res.body.error.fields).toEqual({ registrationCertificate: expect.any(String) });
  });

  it('removes the stored certificate when the sign-up fails (duplicate registration number)', async () => {
    const first = ngoBody();
    await request(app).post(`${WEB}/auth/ngo/signup`).send(first).expect(201);
    const before = await pool.query('SELECT count(*)::int AS n FROM ngo_profiles WHERE certificate_storage_key IS NOT NULL');
    const res = await multipartSignup(
      { registrationNumber: first.registrationNumber },
      { bytes: PDF, name: 'c.pdf', type: 'application/pdf' },
    ).req;
    expectError(res, 409, 'REGISTRATION_NUMBER_TAKEN');
    const after = await pool.query('SELECT count(*)::int AS n FROM ngo_profiles WHERE certificate_storage_key IS NOT NULL');
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });
});

// ---------------------------------------------------------------- W3
describe('W3 POST /web/auth/admin/signup', () => {
  it('right invite code: 201 admin with organization null and a cookie', async () => {
    const body = adminBody();
    const res = await request(app).post(`${WEB}/auth/admin/signup`).send(body).expect(201);
    expectSessionCookie(res);
    expectWebTokens(res.body);
    expect(res.body.data.account).toEqual({
      id: expect.any(String),
      role: 'admin',
      name: 'Usman Tariq',
      email: body.email,
      status: 'active',
      organization: null,
      createdAt: expect.stringMatching(ISO_Z),
      lastLoginAt: expect.stringMatching(ISO_Z),
    });
    const me = await request(app).get(`${WEB}/me`).set('Authorization', `Bearer ${res.body.data.tokens.accessToken}`);
    expect(me.body.data.welcome).toEqual({ title: 'Welcome, Usman', subtitle: 'Cipher · Administrator', lastLoginAt: null });
  });

  it('wrong invite code: 403 INVALID_INVITE_CODE, nothing created, no cookie', async () => {
    const body = adminBody({ inviteCode: 'wrong-code' });
    const res = await request(app).post(`${WEB}/auth/admin/signup`).send(body);
    expectError(res, 403, 'INVALID_INVITE_CODE');
    expect(rtCookie(res)).toBeUndefined();
    const { rowCount } = await pool.query('SELECT 1 FROM accounts WHERE email = $1', [body.email]);
    expect(rowCount).toBe(0);
  });

  it('a wrong invite code does not reveal whether the email exists', async () => {
    const res = await request(app).post(`${WEB}/auth/admin/signup`).send(adminBody({ email: DEMO_USER.email, inviteCode: 'nope' }));
    expectError(res, 403, 'INVALID_INVITE_CODE');
  });

  it('409 EMAIL_TAKEN with the right code, 400 when the code is missing', async () => {
    expectError(await request(app).post(`${WEB}/auth/admin/signup`).send(adminBody({ email: DEMO_USER.email })), 409, 'EMAIL_TAKEN');
    const missing = await request(app).post(`${WEB}/auth/admin/signup`).send(adminBody({ inviteCode: undefined }));
    expectError(missing, 400, 'VALIDATION_ERROR');
    expect(missing.body.error.fields).toEqual({ inviteCode: 'Invite code is required' });
  });
});

// ---------------------------------------------------------------- role separation
describe('role separation between app and web', () => {
  it('web routes reject app user tokens with 403 "Please use the Cipher mobile app"', async () => {
    const token = signAccessToken({ id: DEMO_USER.id, role: 'user' });
    const res = await request(app).get(`${WEB}/me`).set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(403);
    expect(res.body.error).toEqual({ code: 'FORBIDDEN', message: 'Please use the Cipher mobile app' });
  });

  it.each(['ngo', 'admin'])('app routes reject %s tokens with 403 FORBIDDEN', async (role) => {
    const token = signAccessToken({ id: crypto.randomUUID(), role });
    for (const path of ['/api/v1/users/me', '/api/v1/alerts', '/api/v1/evidence', '/api/v1/wallet', '/api/v1/subscription']) {
      expectError(await request(app).get(path).set('Authorization', `Bearer ${token}`), 403, 'FORBIDDEN');
    }
  });

  it('W6 needs a token and returns TOKEN_EXPIRED for an expired one', async () => {
    expectError(await request(app).get(`${WEB}/me`), 401, 'INVALID_TOKEN');
    const now = Math.floor(Date.now() / 1000);
    const jwt = require('jsonwebtoken');
    const expired = jwt.sign({ sub: crypto.randomUUID(), role: 'ngo', jti: 'x', iat: now - 1000, exp: now - 1 }, config.jwtAccessSecret);
    expectError(await request(app).get(`${WEB}/me`).set('Authorization', `Bearer ${expired}`), 401, 'TOKEN_EXPIRED');
  });

  it('the mobile A7 refresh endpoint does not accept a web refresh token', async () => {
    const res = await request(app).post(`${WEB}/auth/ngo/signup`).send(ngoBody()).expect(201);
    expectError(
      await request(app).post('/api/v1/auth/refresh').send({ refreshToken: rtValue(res) }),
      401,
      'REFRESH_TOKEN_INVALID',
    );
  });
});

// ---------------------------------------------------------------- forgot/reset for web
describe('forgot / reset password for web accounts (A4-A6 with client web)', () => {
  it('emails a portal-worded link; reset reports accountType ngo and ends all web sessions', async () => {
    const body = ngoBody();
    const agent = request.agent(app);
    await agent.post(`${WEB}/auth/ngo/signup`).send(body).expect(201);

    clearOutbox();
    await request(app).post(`${WEB}/auth/forgot-password`).send({ email: body.email }).expect(200);
    const mail = getOutbox().find((m) => m.to === body.email.toLowerCase());
    expect(mail.text).toMatch(/Cipher portal/);
    const token = new URL(mail.text.match(/https?:\/\/\S+/)[0]).searchParams.get('token');

    const check = await request(app).get('/api/v1/auth/reset-password/validate').query({ token }).expect(200);
    expect(check.body.data.accountType).toBe('ngo');
    const reset = await request(app).post('/api/v1/auth/reset-password').send({ token, newPassword: 'NewStrong@1' }).expect(200);
    expect(reset.body.data.accountType).toBe('ngo');

    expectError(await refreshWith(agent), 401, 'REFRESH_TOKEN_REUSED');
    await request(app).post(`${WEB}/auth/login`).send({ email: body.email, password: 'NewStrong@1' }).expect(200);
  });
});

// ---------------------------------------------------------------- CORS
describe('CORS for the web portal', () => {
  it('answers the preflight for http://localhost:5173 with credentials and the needed headers', async () => {
    const res = await request(app)
      .options(`${WEB}/auth/refresh`)
      .set('Origin', WEB_ORIGIN)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'content-type,authorization,x-client');
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe(WEB_ORIGIN);
    expect(res.headers['access-control-allow-credentials']).toBe('true');
    expect(res.headers['access-control-allow-headers']).toMatch(/x-client/i);
    expect(res.headers['access-control-allow-methods']).toMatch(/POST/);
  });

  it('sends the CORS headers on the real response and refuses other origins', async () => {
    const ok = await request(app).post(`${WEB}/auth/logout`).set('Origin', WEB_ORIGIN);
    expect(ok.headers['access-control-allow-origin']).toBe(WEB_ORIGIN);
    expect(ok.headers['access-control-allow-credentials']).toBe('true');
    const evil = await request(app).options(`${WEB}/auth/refresh`).set('Origin', 'http://evil.example')
      .set('Access-Control-Request-Method', 'POST');
    expect(evil.headers['access-control-allow-origin']).not.toBe('http://evil.example');
  });
});
