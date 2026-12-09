'use strict';

/**
 * NGO sign-up email OTP, shaped like the web portal's API_CONTRACT.md (user decision):
 *   W2a POST /web/auth/ngo/signup/send-otp    { email }       -> { email, expiresIn, resendIn }
 *   W2b POST /web/auth/ngo/signup/verify-otp  { email, otp }  -> { verificationToken, expiresIn }
 *   W2  POST /web/auth/ngo/signup now requires emailVerificationToken (403 EMAIL_NOT_VERIFIED).
 * Errors: OTP_INVALID / OTP_EXPIRED / OTP_ATTEMPTS_EXCEEDED, all 400. Same code rules as the
 * app's /auth/email-otp/* (tests/emailOtp.test.js), whose error codes are unchanged; codes
 * and tokens are kept apart per flow.
 */

const jwt = require('jsonwebtoken');
const request = require('supertest');
const app = require('../src/app');
const config = require('../src/config');
const { pool } = require('../src/db');
const emailService = require('../src/services/email.service');
const { seedDemo, emailVerificationTokenFor, ngoVerificationTokenFor, registerBody, DEMO_USER } =
  require('./helpers/fixtures');

const WEB = '/api/v1/web/auth/ngo/signup';
const send = (body) => request(app).post(`${WEB}/send-otp`).send(body);
const verify = (body) => request(app).post(`${WEB}/verify-otp`).send(body);
const signup = (body) => request(app).post(WEB).send(body);

let n = 0;
const newEmail = () => `ngo.otp${(n += 1)}.${Date.now()}@safehaven.org.pk`;

/** Minimal valid W2 body (without a token unless given). */
const ngoForm = (email, extra = {}) => ({
  contactPersonName: 'Fatima Malik',
  contactPersonDesignation: 'Director',
  email,
  password: 'Strong@123',
  organizationName: 'Safe Haven Foundation',
  organizationType: 'SHELTER',
  registrationNumber: `NGO-OTP-${(n += 1)}-${Date.now()}`,
  phone: '+924235761234',
  helplineNumber: '1099',
  is24x7: true,
  services: ['SHELTER'],
  city: 'Lahore',
  province: 'Punjab',
  address: '21-A, Model Town',
  website: null,
  acceptTerms: true,
  confirmAccuracy: true,
  consentConfidentiality: true,
  ...extra,
});

function lastCodeFor(to) {
  const mail = [...emailService.getOutbox()].reverse().find((m) => m.to === to);
  if (!mail) throw new Error(`no email sent to ${to}`);
  return mail.text.match(/code is (\d{6})/)[1];
}
const otherCode = (code) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');

/** send-otp + verify-otp; returns the verification token. */
async function verifiedToken(email) {
  await send({ email }).expect(200);
  return (await verify({ email, otp: lastCodeFor(email) }).expect(200)).body.data.verificationToken;
}

const expectError = (res, status, code) => {
  expect(res.status).toBe(status);
  expect(res.body.success).toBe(false);
  expect(res.body.error.code).toBe(code);
};
const accountCount = async (email) =>
  (await pool.query('SELECT count(*)::int AS n FROM accounts WHERE lower(email) = $1', [email])).rows[0].n;

beforeAll(async () => {
  await seedDemo();
});
beforeEach(() => emailService.clearOutbox());
afterEach(() => jest.restoreAllMocks());

// ---------------------------------------------------------------- send-otp
describe('POST /web/auth/ngo/signup/send-otp', () => {
  it('emails a 6-digit code and returns 200 { email, expiresIn, resendIn }', async () => {
    const email = newEmail();
    const res = await send({ email: `  ${email.toUpperCase()} ` }).expect(200);
    expect(res.body).toEqual({ success: true, data: { email, expiresIn: 600, resendIn: 60 } });
    const outbox = emailService.getOutbox();
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({ to: email, subject: 'Your Cipher verification code' });
    expect(lastCodeFor(email)).toMatch(/^\d{6}$/);

    // Only the HMAC is stored, under the NGO purpose.
    const { rows } = await pool.query('SELECT purpose, code_hash FROM email_otps WHERE email = $1', [email]);
    expect(rows).toEqual([{ purpose: 'ngo_signup', code_hash: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
    expect(rows[0].code_hash).not.toContain(lastCodeFor(email));
  });

  it('ignores the other form fields the portal may send along', async () => {
    const email = newEmail();
    await send(ngoForm(email)).expect(200);
    expect(emailService.getOutbox()).toHaveLength(1);
  });

  it('lets the portal (another origin) read Retry-After', async () => {
    const config = require('../src/config');
    const email = newEmail();
    await send({ email }).expect(200);
    const again = await request(app)
      .post('/api/v1/web/auth/ngo/signup/send-otp')
      .set('Origin', config.webOrigin)
      .send({ email });
    expect(again.status).toBe(429);
    expect(again.headers['access-control-allow-origin']).toBe(config.webOrigin);
    expect(again.headers['access-control-expose-headers']).toMatch(/Retry-After/i);
  });

  it('returns 400 VALIDATION_ERROR with fields.email for a missing or invalid email', async () => {
    const res = await send({ email: 'not-an-email' });
    expectError(res, 400, 'VALIDATION_ERROR');
    expect(res.body.error.fields).toEqual({ email: expect.any(String) });
    expectError(await send({}), 400, 'VALIDATION_ERROR');
  });

  it('returns 409 EMAIL_TAKEN for an email that already has an account, sends nothing', async () => {
    const res = await send({ email: DEMO_USER.email.toUpperCase() });
    expectError(res, 409, 'EMAIL_TAKEN');
    expect(res.body.error.fields).toEqual({ email: 'This email is already registered' });
    expect(emailService.getOutbox()).toHaveLength(0);
  });

  it('returns 429 TOO_MANY_REQUESTS with Retry-After on a resend within 60 s', async () => {
    const email = newEmail();
    await send({ email }).expect(200);
    const again = await send({ email });
    expectError(again, 429, 'TOO_MANY_REQUESTS');
    expect(again.body.error.message).toBe('Please wait a minute before requesting another code.');
    expect(Number(again.headers['retry-after'])).toBeGreaterThanOrEqual(55);
    expect(Number(again.headers['retry-after'])).toBeLessThanOrEqual(60);
    expect(emailService.getOutbox()).toHaveLength(1);
  });

  it('returns 429 with Retry-After after 5 codes to one email in 15 minutes', async () => {
    const email = newEmail();
    await pool.query(
      `INSERT INTO email_otp_sends (email, sent_at)
       SELECT $1, now() - interval '10 minutes' FROM generate_series(1, 5)`,
      [email],
    );
    const res = await send({ email });
    expectError(res, 429, 'TOO_MANY_REQUESTS');
    expect(res.body.error.message).toBe('Too many codes requested. Please try again in 15 minutes.');
    // The oldest send leaves the 15-minute window in about 5 minutes.
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(290);
    expect(Number(res.headers['retry-after'])).toBeLessThanOrEqual(300);

    // Sends older than 15 minutes no longer count.
    await pool.query(`UPDATE email_otp_sends SET sent_at = now() - interval '16 minutes' WHERE email = $1`, [email]);
    await send({ email }).expect(200);
  });

  it('returns 502 EMAIL_SEND_FAILED and keeps no code when the email cannot be sent', async () => {
    const email = newEmail();
    jest.spyOn(emailService, 'sendEmail').mockRejectedValue(Object.assign(new Error('smtp down'), { code: 'ECONNECTION' }));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    expectError(await send({ email }), 502, 'EMAIL_SEND_FAILED');
    const { rowCount } = await pool.query('SELECT 1 FROM email_otps WHERE email = $1', [email]);
    expect(rowCount).toBe(0);
  });
});

// ---------------------------------------------------------------- verify-otp
describe('POST /web/auth/ngo/signup/verify-otp', () => {
  it('returns { verificationToken, expiresIn: 1800 } for the right code, and the code then works no more', async () => {
    const email = newEmail();
    await send({ email }).expect(200);
    const code = lastCodeFor(email);
    const res = await verify({ email: email.toUpperCase(), otp: code }).expect(200);
    expect(res.body).toEqual({ success: true, data: { verificationToken: expect.any(String), expiresIn: 1800 } });

    const payload = jwt.verify(res.body.data.verificationToken, config.otp.verifySecret);
    expect(payload).toMatchObject({ email, purpose: 'ngo_signup_email_verified' });
    expect(payload.exp - payload.iat).toBe(30 * 60);

    expectError(await verify({ email, otp: code }), 400, 'OTP_EXPIRED');
  });

  it('OTP_INVALID with attempts left (also in fields.otp), then OTP_ATTEMPTS_EXCEEDED on the 5th', async () => {
    const email = newEmail();
    await send({ email }).expect(200);
    const wrong = otherCode(lastCodeFor(email));
    const lefts = [];
    for (let i = 0; i < 4; i += 1) {
      const res = await verify({ email, otp: wrong });
      expectError(res, 400, 'OTP_INVALID');
      expect(res.body.error.fields).toEqual({ otp: res.body.error.message });
      lefts.push(res.body.error.message);
    }
    expect(lefts).toEqual([
      'Incorrect code. 4 attempts left.',
      'Incorrect code. 3 attempts left.',
      'Incorrect code. 2 attempts left.',
      'Incorrect code. 1 attempt left.',
    ]);
    const locked = await verify({ email, otp: wrong });
    expectError(locked, 400, 'OTP_ATTEMPTS_EXCEEDED');
    expect(locked.body.error.message).toBe('Too many wrong attempts. Request a new code.');
    // The code is gone: even the right one now needs a new send.
    expectError(await verify({ email, otp: lastCodeFor(email) }), 400, 'OTP_EXPIRED');
  });

  it('returns 400 OTP_EXPIRED for a code older than 10 minutes, and when no code was requested', async () => {
    const email = newEmail();
    await send({ email }).expect(200);
    await pool.query("UPDATE email_otps SET expires_at = now() - interval '1 second' WHERE email = $1", [email]);
    const res = await verify({ email, otp: lastCodeFor(email) });
    expectError(res, 400, 'OTP_EXPIRED');
    expect(res.body.error.message).toBe('This code has expired. Tap "Resend code" to get a new one.');
    expectError(await verify({ email: newEmail(), otp: '123456' }), 400, 'OTP_EXPIRED');
  });

  it('returns 400 VALIDATION_ERROR with fields.otp for an otp that is not 6 digits or missing', async () => {
    for (const otp of ['12a45', '1234567', 123456, undefined]) {
      const res = await verify({ email: newEmail(), otp });
      expectError(res, 400, 'VALIDATION_ERROR');
      expect(res.body.error.fields).toEqual({ otp: 'Enter the 6-digit code' });
    }
  });

  it('keeps leading zeros (the otp is a string)', async () => {
    const email = newEmail();
    jest.spyOn(require('node:crypto'), 'randomInt').mockReturnValue(4821);
    await send({ email }).expect(200);
    expect(lastCodeFor(email)).toBe('004821');
    await verify({ email, otp: '004821' }).expect(200);
  });

  it('keeps app and NGO codes apart', async () => {
    const email = newEmail();
    await request(app).post('/api/v1/auth/email-otp/send').send({ email, purpose: 'signup' }).expect(200);
    // An app sign-up code cannot be verified on the NGO endpoint.
    expectError(await verify({ email, otp: lastCodeFor(email) }), 400, 'OTP_EXPIRED');
  });
});

// ---------------------------------------------------------------- W2 requires the token
describe('W2 POST /web/auth/ngo/signup with email verification', () => {
  it('send-otp -> verify-otp -> signup: 201, verified account, the token is used up', async () => {
    const email = newEmail();
    const token = await verifiedToken(email);
    const res = await signup(ngoForm(email, { emailVerificationToken: token })).expect(201);
    expect(res.body.data.account).toMatchObject({ role: 'ngo', email, status: 'pending_approval' });

    const { rows: [acc] } = await pool.query('SELECT is_verified FROM accounts WHERE email = $1', [email]);
    expect(acc.is_verified).toBe(true);

    // The same token cannot create a second NGO.
    const again = await signup(ngoForm(email, { emailVerificationToken: token }));
    expectError(again, 403, 'EMAIL_NOT_VERIFIED');
    expect(again.body.error.message).toBe('This verification was already used. Please verify your email again.');
  });

  it('returns 403 EMAIL_NOT_VERIFIED without a token (or with junk), and creates nothing', async () => {
    const email = newEmail();
    for (const emailVerificationToken of [undefined, '', 'junk', 42]) {
      const res = await signup(ngoForm(email, { emailVerificationToken }));
      expectError(res, 403, 'EMAIL_NOT_VERIFIED');
      expect(res.body.error.message).toBe('Please verify your email with the code we sent before registering.');
    }
    expect(await accountCount(email)).toBe(0);
  });

  it('rejects a token for another email, an app sign-up token, and an expired token', async () => {
    const email = newEmail();
    expectError(await signup(ngoForm(email, { emailVerificationToken: ngoVerificationTokenFor(newEmail()) })),
      403, 'EMAIL_NOT_VERIFIED');
    expectError(await signup(ngoForm(email, { emailVerificationToken: emailVerificationTokenFor(email) })),
      403, 'EMAIL_NOT_VERIFIED');

    const expired = jwt.sign(
      { email, purpose: 'ngo_signup_email_verified', iat: Math.floor(Date.now() / 1000) - 3600 },
      config.otp.verifySecret,
      { algorithm: 'HS256', expiresIn: 1800, jwtid: '0f8fad5b-d9cb-469f-a165-70867728950e' },
    );
    const old = await signup(ngoForm(email, { emailVerificationToken: expired }));
    expectError(old, 403, 'EMAIL_NOT_VERIFIED'); // the portal contract has no VERIFICATION_EXPIRED
    expect(old.body.error.message).toBe('Your email verification has expired. Please verify your email again.');
    expect(await accountCount(email)).toBe(0);
  });

  it('an NGO token cannot register an app user (A3)', async () => {
    const body = registerBody();
    body.emailVerificationToken = ngoVerificationTokenFor(body.email);
    expectError(await request(app).post('/api/v1/auth/register').send(body), 403, 'EMAIL_NOT_VERIFIED');
  });

  it('a field error after the code keeps the token: fix the field and resubmit without a new code', async () => {
    const taken = ngoForm(newEmail());
    taken.emailVerificationToken = ngoVerificationTokenFor(taken.email);
    await signup(taken).expect(201);

    const email = newEmail();
    const token = await verifiedToken(email);
    const dup = await signup(ngoForm(email, { emailVerificationToken: token, registrationNumber: taken.registrationNumber }));
    expectError(dup, 409, 'REGISTRATION_NUMBER_TAKEN');
    const bad = await signup(ngoForm(email, { emailVerificationToken: token, phone: '0300' }));
    expectError(bad, 400, 'VALIDATION_ERROR');

    emailService.clearOutbox();
    await signup(ngoForm(email, { emailVerificationToken: token })).expect(201);
    expect(emailService.getOutbox()).toHaveLength(0); // no new code was needed
  });

  it('the token is checked before EMAIL_TAKEN (no account discovery without a code)', async () => {
    expectError(await signup(ngoForm(DEMO_USER.email)), 403, 'EMAIL_NOT_VERIFIED');
  });

  it('accepts the verify-otp key "verificationToken" as an alias', async () => {
    const email = newEmail();
    const token = await verifiedToken(email);
    await signup(ngoForm(email, { verificationToken: token })).expect(201);
  });

  it('works as a multipart form field next to the certificate', async () => {
    const email = newEmail();
    const token = await verifiedToken(email);
    let r = request(app).post(WEB);
    for (const [key, value] of Object.entries(ngoForm(email, { emailVerificationToken: token }))) {
      if (value === null || value === undefined) continue;
      if (Array.isArray(value)) value.forEach((v) => { r = r.field(key, v); });
      else r = r.field(key, String(value));
    }
    const res = await r.expect(201);
    expect(res.body.data.account.email).toBe(email);
  });
});
