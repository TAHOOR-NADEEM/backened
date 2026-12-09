'use strict';

/**
 * Contract test (spec sections 2, 4-7, 9): walks all 35 in-scope checklist endpoints (31 from the
 * spec, the 2 app email OTP endpoints E1 send / E2 verify, and the 2 NGO sign-up OTP endpoints
 * WE1 send-otp / WE2 verify-otp; B1 SOS trigger and C8 SOS recording upload are out of scope)
 * in one flow and
 * checks every success body against the exact key sets of the spec objects, plus the global
 * rules: camelCase keys, optional values present as null (exact key sets), dates ISO with Z,
 * money as numbers, no secrets. Also: envelope on framework errors, no N+1 in alert lists.
 */

const crypto = require('node:crypto');
const request = require('supertest');
const app = require('../src/app');
const config = require('../src/config');
const db = require('../src/db');
const { pool } = db;
const { getOutbox, clearOutbox } = require('../src/services/email.service');
const { seedDemo, registerBody, insertAlert, DEMO_USER } = require('./helpers/fixtures');

// ------------------------------------------------------------------ spec object shapes
const SHAPES = {
  User: ['id', 'fullName', 'age', 'email', 'gender', 'nationality', 'province', 'city', 'address', 'cnic',
    'isVerified', 'faceEnrolled', 'createdAt'],
  Contact: ['id', 'slot', 'name', 'phone', 'relationship'],
  Permissions: ['camera', 'microphone', 'helplineSharing'],
  AppTokens: ['accessToken', 'refreshToken', 'accessTokenExpiresIn'],
  WebTokens: ['accessToken', 'accessTokenExpiresIn'],
  SosAlert: ['id', 'createdAt', 'triggerType', 'channel', 'status', 'recipients', 'location', 'message', 'smsCost',
    'evidenceId'],
  Recipient: ['name', 'phone', 'status'],
  Location: ['lat', 'lng', 'address'],
  Evidence: ['id', 'type', 'source', 'title', 'createdAt', 'durationSec', 'sizeBytes', 'encrypted', 'alertId',
    'location', 'uploadStatus'],
  Wallet: ['balance', 'currency', 'transactions'],
  Transaction: ['id', 'type', 'amount', 'status', 'method', 'description', 'createdAt'],
  Subscription: ['status', 'planId', 'planName', 'price', 'startedAt', 'expiresAt', 'autoRenew'],
  Plan: ['id', 'name', 'price', 'currency', 'durationDays', 'durationLabel', 'benefits'],
  Payment: ['paymentId', 'status', 'amount', 'method', 'failureReason'],
  WebAccount: ['id', 'role', 'name', 'email', 'status', 'organization', 'createdAt', 'lastLoginAt'],
  // Spec fields + portal sign-up details (migration 003, user decision).
  Organization: ['name', 'registrationNumber', 'phone', 'city', 'province', 'address', 'website',
    'organizationType', 'yearEstablished', 'contactPersonDesignation', 'helplineNumber', 'is24x7',
    'operatingHours', 'languages', 'services', 'postalCode', 'coverageAreas', 'hasCertificate', 'approvedAt'],
  Welcome: ['title', 'subtitle', 'lastLoginAt'],
};

// What each endpoint's `data` must contain (null = data: null).
const DATA = {
  A1: { user: 'User', tokens: 'AppTokens' },
  A2: { available: 'boolean' },
  A3: { user: 'User', tokens: 'AppTokens' },
  A4: { message: 'string' },
  A5: { valid: 'boolean', email: 'string', accountType: 'string' },
  A6: { message: 'string', accountType: 'string' },
  A7: { tokens: 'AppTokens' },
  A8: null,
  E1: { message: 'string', expiresIn: 'number', resendAfter: 'number' }, // POST /auth/email-otp/send
  E2: { verificationToken: 'string' }, // POST /auth/email-otp/verify
  WE1: { email: 'string', expiresIn: 'number', resendIn: 'number' }, // W2a POST /web/auth/ngo/signup/send-otp
  WE2: { verificationToken: 'string', expiresIn: 'number' }, // W2b POST /web/auth/ngo/signup/verify-otp
  C1: { user: 'User', emergencyContacts: ['Contact'], permissions: 'Permissions' },
  C2: { user: 'User' },
  C3: { emergencyContacts: ['Contact'] },
  C4: { permissions: 'Permissions' },
  C5: { user: 'User' },
  C6: { evidence: ['Evidence'], nextCursor: 'string|null' },
  C7: { evidence: 'Evidence' },
  C10: null,
  C11: { alerts: ['SosAlert'], nextCursor: 'string|null' },
  C12: { alert: 'SosAlert', evidence: 'Evidence|null' },
  C13: { wallet: 'Wallet' },
  C14: { subscription: 'Subscription' },
  C15: { plans: ['Plan'] },
  C16: { subscription: 'Subscription' },
  C17: { subscription: 'Subscription' },
  C18: { payment: 'Payment', wallet: 'Wallet', subscription: 'Subscription' },
  W1: { account: 'WebAccount', tokens: 'WebTokens' },
  W2: { account: 'WebAccount', tokens: 'WebTokens' },
  W3: { account: 'WebAccount', tokens: 'WebTokens' },
  W4: { tokens: 'WebTokens', account: 'WebAccount' },
  W5: null,
  W6: { account: 'WebAccount', welcome: 'Welcome' },
};

// Nested objects inside the shapes above.
const NESTED = {
  SosAlert: { recipients: ['Recipient'], location: 'Location|null' },
  Wallet: { transactions: ['Transaction'] },
  WebAccount: { organization: 'Organization|null' },
};

const MONEY_KEYS = new Set(['balance', 'amount', 'price', 'smsCost']);
const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const FORBIDDEN_KEY = /hash|password|secret|storagekey|^iv$|cvv|cardnumber/i;

function checkConventions(value, where) {
  if (Array.isArray(value)) return value.forEach((v, i) => checkConventions(v, `${where}[${i}]`));
  if (value === null || typeof value !== 'object') return;
  for (const [key, v] of Object.entries(value)) {
    const at = `${where}.${key}`;
    expect({ at, camelCase: /^[a-z][a-zA-Z0-9]*$/.test(key) }).toEqual({ at, camelCase: true });
    expect({ at, forbidden: FORBIDDEN_KEY.test(key) }).toEqual({ at, forbidden: false });
    expect({ at, undefined: v === undefined }).toEqual({ at, undefined: false });
    if (/At$/.test(key)) expect({ at, isoZ: v === null || ISO_Z.test(v) }).toEqual({ at, isoZ: true });
    if (MONEY_KEYS.has(key)) expect({ at, number: v === null || typeof v === 'number' }).toEqual({ at, number: true });
    checkConventions(v, at);
  }
}

function checkType(value, type, where) {
  if (Array.isArray(type)) {
    expect({ where, isArray: Array.isArray(value) }).toEqual({ where, isArray: true });
    value.forEach((v, i) => checkType(v, type[0], `${where}[${i}]`));
    return;
  }
  const options = type.split('|');
  if (value === null) {
    expect({ where, nullAllowed: options.includes('null') }).toEqual({ where, nullAllowed: true });
    return;
  }
  const [main] = options.filter((o) => o !== 'null');
  if (['string', 'boolean', 'number'].includes(main)) {
    expect({ where, type: typeof value }).toEqual({ where, type: main });
    return;
  }
  expect({ where, keys: Object.keys(value).sort() }).toEqual({ where, keys: [...SHAPES[main]].sort() });
  for (const [key, nestedType] of Object.entries(NESTED[main] || {})) checkType(value[key], nestedType, `${where}.${key}`);
}

const checked = new Set();
/** Assert the envelope + shape of a success response for checklist id `id`. */
function expectContract(id, res, status = 200) {
  expect({ id, status: res.status }).toEqual({ id, status });
  expect(Object.keys(res.body).filter((k) => k !== 'message').sort()).toEqual(['data', 'success']);
  expect(res.body.success).toBe(true);
  const spec = DATA[id];
  if (spec === null) {
    expect({ id, data: res.body.data }).toEqual({ id, data: null });
  } else {
    expect({ id, keys: Object.keys(res.body.data).sort() }).toEqual({ id, keys: Object.keys(spec).sort() });
    for (const [key, type] of Object.entries(spec)) checkType(res.body.data[key], type, `${id}.${key}`);
    checkConventions(res.body.data, id);
  }
  checked.add(id);
}

// ------------------------------------------------------------------ the flow
const auth = (t) => ({ Authorization: `Bearer ${t}` });
const IV = crypto.randomBytes(12).toString('base64');

beforeAll(async () => {
  await seedDemo({ activity: true });
});

describe('all 35 in-scope checklist endpoints follow the spec shapes and conventions', () => {
  const s = {}; // shared state along the flow

  it('A1-A8 (app auth)', async () => {
    const reg = registerBody({ cnic: null });
    expectContract('A2', await request(app).post('/api/v1/auth/check-email').send({ email: reg.email }));
    clearOutbox();
    expectContract('E1', await request(app).post('/api/v1/auth/email-otp/send').send({ email: reg.email, purpose: 'signup' }));
    const code = getOutbox()[0].text.match(/code is (\d{6})/)[1];
    const e2 = await request(app).post('/api/v1/auth/email-otp/verify').send({ email: reg.email, code, purpose: 'signup' });
    expectContract('E2', e2);
    reg.emailVerificationToken = e2.body.data.verificationToken;
    const a3 = await request(app).post('/api/v1/auth/register').send(reg);
    expectContract('A3', a3, 201);
    expect(a3.body.data.user.cnic).toBeNull(); // optional value present as null

    const a1 = await request(app).post('/api/v1/auth/login').send({ email: DEMO_USER.email, password: DEMO_USER.password });
    expectContract('A1', a1);
    s.token = a1.body.data.tokens.accessToken;
    const a7 = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: a1.body.data.tokens.refreshToken });
    expectContract('A7', a7);
    s.token = a7.body.data.tokens.accessToken;
    s.refreshToken = a7.body.data.tokens.refreshToken;

    clearOutbox();
    expectContract('A4', await request(app).post('/api/v1/auth/forgot-password').send({ email: reg.email, client: 'mobile' }));
    const link = getOutbox()[0].text.match(/https?:\/\/\S+/)[0];
    const resetToken = new URL(link).searchParams.get('token');
    expectContract('A5', await request(app).get('/api/v1/auth/reset-password/validate').query({ token: resetToken }));
    expectContract('A6', await request(app).post('/api/v1/auth/reset-password').send({ token: resetToken, newPassword: 'NewStrong@1' }));
  });

  it('C1-C5 (profile)', async () => {
    const c1 = await request(app).get('/api/v1/users/me').set(auth(s.token));
    expectContract('C1', c1);
    s.contacts = c1.body.data.emergencyContacts;
    expectContract('C2', await request(app).patch('/api/v1/users/me').set(auth(s.token)).send({ city: 'Lahore' }));
    expectContract('C3', await request(app).put('/api/v1/users/me/emergency-contacts').set(auth(s.token)).send({ contacts: s.contacts }));
    expectContract('C4', await request(app).patch('/api/v1/users/me/permissions').set(auth(s.token))
      .send({ camera: true, microphone: true, helplineSharing: true }));
    expectContract('C5', await request(app).patch('/api/v1/users/me/face-enrollment').set(auth(s.token)).send({ enrolled: true }));
  });

  it('C11, C12 (alert history: the seeded alerts)', async () => {
    const c11 = await request(app).get('/api/v1/alerts').set(auth(s.token));
    expectContract('C11', c11);
    s.alertId = c11.body.data.alerts[0].id;
    expectContract('C12', await request(app).get(`/api/v1/alerts/${s.alertId}`).set(auth(s.token)));
  });

  it('C6-C10 (evidence)', async () => {
    const bytes = crypto.randomBytes(2048);
    const c7 = await request(app).post('/api/v1/evidence').set(auth(s.token))
      .field('type', 'photo').field('source', 'manual').field('iv', IV)
      .attach('file', bytes, { filename: 'p.bin', contentType: 'application/octet-stream' });
    expectContract('C7', c7, 201);
    expectContract('C6', await request(app).get('/api/v1/evidence').set(auth(s.token)));

    const c9 = await request(app).get(`/api/v1/evidence/${c7.body.data.evidence.id}/file`).set(auth(s.token))
      .buffer(true).parse((res, cb) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); });
    expect(c9.status).toBe(200);
    expect(c9.headers['content-type']).toBe('application/octet-stream');
    expect(c9.headers['x-evidence-iv']).toBe(IV);
    expect(c9.body.equals(bytes)).toBe(true);
    checked.add('C9');

    expectContract('C10', await request(app).delete(`/api/v1/evidence/${c7.body.data.evidence.id}`).set(auth(s.token)));
  });

  it('C13-C18 (wallet, subscription, payments)', async () => {
    expectContract('C13', await request(app).get('/api/v1/wallet').set(auth(s.token)));
    const c14 = await request(app).get('/api/v1/subscription').set(auth(s.token));
    expectContract('C14', c14);
    expect(c14.body.data.subscription).toEqual({
      status: 'none', planId: null, planName: null, price: null, startedAt: null, expiresAt: null, autoRenew: false,
    });
    expectContract('C15', await request(app).get('/api/v1/subscription/plans').set(auth(s.token)));
    expectContract('C18', await request(app).post('/api/v1/payments').set(auth(s.token)).set('Idempotency-Key', crypto.randomUUID())
      .send({ amount: 299, purpose: 'subscription', method: 'card', cardLast4: '4242', accountNumber: null }));
    expectContract('C16', await request(app).post('/api/v1/subscription/cancel').set(auth(s.token)));
    expectContract('C17', await request(app).post('/api/v1/subscription/renew').set(auth(s.token)));
  });

  it('A8 (logout)', async () => {
    expectContract('A8', await request(app).post('/api/v1/auth/logout').set(auth(s.token)).send({ refreshToken: s.refreshToken }));
  });

  it('W1-W6 (web portal)', async () => {
    const agent = request.agent(app);
    const email = `ngo.${Date.now()}@example.org`;
    clearOutbox();
    expectContract('WE1', await request(app).post('/api/v1/web/auth/ngo/signup/send-otp').send({ email }));
    const ngoCode = getOutbox()[0].text.match(/code is (\d{6})/)[1];
    const we2 = await request(app).post('/api/v1/web/auth/ngo/signup/verify-otp').send({ email, otp: ngoCode });
    expectContract('WE2', we2);
    expectContract('W2', await agent.post('/api/v1/web/auth/ngo/signup').send({
      emailVerificationToken: we2.body.data.verificationToken,
      contactPersonName: 'Fatima Malik', email, password: 'Strong@123', organizationName: 'Safe Haven Foundation',
      registrationNumber: `NGO-${Date.now()}`, phone: '+924235761234', city: 'Lahore', province: 'Punjab',
      address: '21-A, Model Town', website: null,
      organizationType: 'SHELTER', contactPersonDesignation: 'Director', helplineNumber: '1099', is24x7: true,
      services: ['SHELTER'], acceptTerms: true, confirmAccuracy: true, consentConfidentiality: true,
    }), 201);
    const w1 = await agent.post('/api/v1/web/auth/login').send({ email, password: 'Strong@123' });
    expectContract('W1', w1);
    expectContract('W4', await agent.post('/api/v1/web/auth/refresh').set('X-Client', 'cipher-web'));
    expectContract('W6', await request(app).get('/api/v1/web/me').set(auth(w1.body.data.tokens.accessToken)));
    expectContract('W5', await agent.post('/api/v1/web/auth/logout'));
    expectContract('W3', await request(app).post('/api/v1/web/auth/admin/signup').send({
      name: 'Usman Tariq', email: `admin.${Date.now()}@cipher.pk`, password: 'Strong@123', inviteCode: config.adminInviteCode,
    }), 201);
  });

  it('covered every checklist endpoint', () => {
    const all = [
      ...Array.from({ length: 8 }, (_, i) => `A${i + 1}`), 'E1', 'E2', 'WE1', 'WE2',
      ...Array.from({ length: 18 }, (_, i) => `C${i + 1}`).filter((id) => id !== 'C8'),
      ...Array.from({ length: 6 }, (_, i) => `W${i + 1}`),
    ];
    expect(all).toHaveLength(35);
    expect(all.filter((id) => !checked.has(id))).toEqual([]);
  });
});

// ------------------------------------------------------------------ envelope everywhere
describe('every error uses the envelope', () => {
  const token = () => require('../src/services/token.service').signAccessToken({ id: DEMO_USER.id, role: 'user' });
  const cases = [
    ['unknown route', () => request(app).get('/api/v1/nope'), 404, 'NOT_FOUND'],
    ['unsupported method', () => request(app).put('/api/v1/wallet').set(auth(token())), 404, 'NOT_FOUND'],
    ['malformed JSON', () => request(app).post('/api/v1/auth/login').set('Content-Type', 'application/json').send('{"a":'), 400, 'VALIDATION_ERROR'],
    ['JSON array body', () => request(app).post('/api/v1/auth/login').send([1, 2]), 400, 'VALIDATION_ERROR'],
    ['body over 100 kb', () => request(app).post('/api/v1/auth/login').send({ email: 'x'.repeat(200 * 1024) }), 413, 'FILE_TOO_LARGE'],
    ['unsupported charset', () => request(app).post('/api/v1/auth/login').set('Content-Type', 'application/json; charset=latin9').send('{}'), 415, 'UNSUPPORTED_TYPE'],
    ['unsupported content-encoding', () => request(app).post('/api/v1/auth/login').set('Content-Type', 'application/json').set('Content-Encoding', 'br2').send('{}'), 415, 'UNSUPPORTED_TYPE'],
    ['undecodable URL param', () => request(app).get('/api/v1/alerts/%E0%A4%A').set(auth(token())), 404, 'NOT_FOUND'],
    ['broken multipart', () => request(app).post('/api/v1/evidence').set(auth(token())).set('Content-Type', 'multipart/form-data; boundary=xyz').send('--xyz\r\nbroken'), 400, 'VALIDATION_ERROR'],
  ];

  it.each(cases)('%s -> %i %s', async (_, send, status, code) => {
    const res = await send();
    expect(res.status).toBe(status);
    expect(res.body).toEqual({ success: false, error: expect.objectContaining({ code, message: expect.any(String) }) });
    expect(Object.keys(res.body.error).every((k) => ['code', 'message', 'fields'].includes(k))).toBe(true);
  });

  it('a JSON array body gets a readable message and no fake field', async () => {
    const res = await request(app).post('/api/v1/auth/login').send([1, 2]);
    expect(res.body.error).toEqual({ code: 'VALIDATION_ERROR', message: 'The request body must be a JSON object.' });
  });
});

// ------------------------------------------------------------------ N+1
describe('C11 alert list has no N+1 queries', () => {
  it('uses the same number of queries for 1 and 8 alerts', async () => {
    const countQueries = async (token) => {
      const spy = jest.spyOn(db, 'query');
      await request(app).get('/api/v1/alerts').set(auth(token)).expect(200);
      const n = spy.mock.calls.length;
      spy.mockRestore();
      return n;
    };
    const make = async (alerts) => {
      const u = await request(app).post('/api/v1/auth/register').send(registerBody());
      const t = u.body.data.tokens.accessToken;
      for (let i = 0; i < alerts; i += 1) await insertAlert(u.body.data.user.id);
      return t;
    };
    const few = await countQueries(await make(1));
    const many = await countQueries(await make(8));
    expect(many).toBe(few);
    expect(few).toBeLessThanOrEqual(3); // page + recipients + evidence ids
  });
});

// ------------------------------------------------------------------ secrets at rest
describe('secrets are stored hashed only', () => {
  it('refresh and reset tokens are SHA-256 hex; passwords are bcrypt cost 12', async () => {
    const { rows: rt } = await pool.query('SELECT token_hash FROM refresh_tokens');
    expect(rt.length).toBeGreaterThan(0);
    expect(rt.every((r) => /^[0-9a-f]{64}$/.test(r.token_hash))).toBe(true);
    const { rows: prt } = await pool.query('SELECT token_hash FROM password_reset_tokens');
    expect(prt.every((r) => /^[0-9a-f]{64}$/.test(r.token_hash))).toBe(true);
    const { rows: acc } = await pool.query('SELECT password_hash FROM accounts');
    expect(acc.every((r) => /^\$2[aby]\$12\$/.test(r.password_hash))).toBe(true);
  });
});
