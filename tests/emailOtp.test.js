'use strict';

/**
 * Email OTP before sign-up (email OTP handoff, Dec 2026):
 * POST /auth/email-otp/send, POST /auth/email-otp/verify, and the A3 register changes.
 */

const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const app = require('../src/app');
const config = require('../src/config');
const { pool } = require('../src/db');
const emailService = require('../src/services/email.service');
const { hashCode } = require('../src/services/emailOtp.service');
const { runOtpCleanup } = require('../src/jobs/otpCleanup');
const { setRateLimitInTests } = require('../src/middleware/rateLimit');
const { seedDemo, registerBody, DEMO_USER } = require('./helpers/fixtures');

const send = (body) => request(app).post('/api/v1/auth/email-otp/send').send(body);
const verify = (body) => request(app).post('/api/v1/auth/email-otp/verify').send(body);
const register = (body) => request(app).post('/api/v1/auth/register').send(body);

let n = 0;
const newEmail = () => `otp${(n += 1)}.${Date.now()}@example.com`;

/** The code from the newest email sent to `to` (tests run in console mode: outbox). */
function lastCodeFor(to) {
  const mail = [...emailService.getOutbox()].reverse().find((m) => m.to === to);
  if (!mail) throw new Error(`no email sent to ${to}`);
  return mail.text.match(/code is (\d{6})/)[1];
}
const otherCode = (code) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');
const otpRow = async (email) =>
  (await pool.query('SELECT * FROM email_otps WHERE email = $1', [email])).rows[0];

/** send + verify; returns the verification token. */
async function verifiedToken(email) {
  await send({ email, purpose: 'signup' }).expect(200);
  const res = await verify({ email, code: lastCodeFor(email), purpose: 'signup' }).expect(200);
  return res.body.data.verificationToken;
}

beforeAll(async () => {
  await seedDemo();
});

beforeEach(() => emailService.clearOutbox());

afterEach(() => jest.restoreAllMocks());

describe('POST /api/v1/auth/email-otp/send', () => {
  it('emails a 6-digit code and returns 200 { message, expiresIn, resendAfter }', async () => {
    const email = newEmail();
    const res = await send({ email: `  ${email.toUpperCase()} `, purpose: 'signup' }).expect(200);

    expect(res.body).toEqual({
      success: true,
      data: { message: 'A verification code has been sent to your email.', expiresIn: 600, resendAfter: 60 },
    });

    const outbox = emailService.getOutbox();
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({ to: email, subject: 'Your Cipher verification code' });
    const code = lastCodeFor(email);
    expect(outbox[0].text).toBe(
      `Your Cipher verification code is ${code}. It expires in 10 minutes.\n\n` +
        "If you didn't try to sign up for Cipher, you can ignore this email.",
    );
    expect(outbox[0].html).toContain(code);
    expect(JSON.stringify(res.body)).not.toContain(code);

    // Only the HMAC is stored, keyed with OTP_SECRET.
    const row = await otpRow(email);
    expect(row).toMatchObject({ purpose: 'signup', attempts: 0, code_hash: hashCode(code) });
    expect(row.code_hash).not.toContain(code);
    const ttl = (row.expires_at - row.sent_at) / 1000;
    expect(ttl).toBe(600);
    const sends = await pool.query('SELECT 1 FROM email_otp_sends WHERE email = $1', [email]);
    expect(sends.rowCount).toBe(1);
  });

  it.each([
    ['a bad email', { email: 'bad', purpose: 'signup' }, 'email', 'Enter a valid email address'],
    ['a missing email', { purpose: 'signup' }, 'email', expect.any(String)],
    ['a wrong purpose', { email: 'a@example.com', purpose: 'login' }, 'purpose', expect.any(String)],
    ['a missing purpose', { email: 'a@example.com' }, 'purpose', expect.any(String)],
  ])('returns 400 VALIDATION_ERROR for %s', async (_, body, field, message) => {
    const res = await send(body).expect(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.fields).toEqual({ [field]: message });
    expect(emailService.getOutbox()).toHaveLength(0);
  });

  it('returns 409 EMAIL_TAKEN with fields.email for a registered email (any case), sends nothing', async () => {
    const res = await send({ email: DEMO_USER.email.toUpperCase(), purpose: 'signup' }).expect(409);
    expect(res.body.error.code).toBe('EMAIL_TAKEN');
    expect(res.body.error.fields).toEqual({ email: expect.any(String) });
    expect(emailService.getOutbox()).toHaveLength(0);
    expect(await otpRow(DEMO_USER.email)).toBeUndefined();
  });

  it('returns 429 TOO_MANY_REQUESTS on a resend within 60 s; later a new code replaces the old one', async () => {
    const email = newEmail();
    await send({ email, purpose: 'signup' }).expect(200);
    const first = lastCodeFor(email);

    const again = await send({ email, purpose: 'signup' }).expect(429);
    expect(again.body.error).toEqual({
      code: 'TOO_MANY_REQUESTS',
      message: 'Please wait a minute before requesting another code.',
    });
    expect(emailService.getOutbox()).toHaveLength(1);

    await pool.query(`UPDATE email_otps SET sent_at = now() - interval '61 seconds', attempts = 2 WHERE email = $1`, [email]);
    await send({ email, purpose: 'signup' }).expect(200);
    const second = lastCodeFor(email);
    expect((await otpRow(email)).attempts).toBe(0);

    if (first !== second) {
      const old = await verify({ email, code: first, purpose: 'signup' }).expect(400);
      expect(old.body.error.code).toBe('INVALID_OTP');
    }
    await verify({ email, code: second, purpose: 'signup' }).expect(200);
  });

  it('returns 429 with Retry-After after 5 sends to one email within 15 minutes', async () => {
    const email = newEmail();
    await pool.query(
      `INSERT INTO email_otp_sends (email, sent_at) SELECT $1, now() - interval '10 minutes' FROM generate_series(1, 5)`,
      [email],
    );
    const res = await send({ email, purpose: 'signup' }).expect(429);
    expect(res.body.error).toEqual({
      code: 'TOO_MANY_REQUESTS',
      message: 'Too many codes requested. Please try again in 15 minutes.',
    });
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(290);

    // Sends older than 15 minutes no longer count.
    await pool.query(`UPDATE email_otp_sends SET sent_at = now() - interval '16 minutes' WHERE email = $1`, [email]);
    await send({ email, purpose: 'signup' }).expect(200);
  });

  it('returns 502 EMAIL_SEND_FAILED and deletes the code when the email cannot be sent', async () => {
    const email = newEmail();
    jest.spyOn(emailService, 'sendEmail').mockRejectedValueOnce(Object.assign(new Error('Invalid login'), { code: 'EAUTH' }));
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});

    const res = await send({ email, purpose: 'signup' }).expect(502);
    expect(res.body.error).toEqual({
      code: 'EMAIL_SEND_FAILED',
      message: "We couldn't send the email right now. Please try again.",
    });
    expect(await otpRow(email)).toBeUndefined();
    expect(errors).toHaveBeenCalledTimes(1);
    expect(errors.mock.calls[0].join(' ')).toContain(email);

    // The user can try again straight away.
    jest.restoreAllMocks();
    await send({ email, purpose: 'signup' }).expect(200);
  });
});

describe('POST /api/v1/auth/email-otp/verify', () => {
  it('returns a one-time verificationToken for the right code and deletes the code', async () => {
    const email = newEmail();
    await send({ email, purpose: 'signup' }).expect(200);
    const code = lastCodeFor(email);

    const res = await verify({ email: email.toUpperCase(), code, purpose: 'signup' }).expect(200);
    expect(Object.keys(res.body.data)).toEqual(['verificationToken']);

    const { verificationToken } = res.body.data;
    const claims = jwt.verify(verificationToken, config.otp.verifySecret, { algorithms: ['HS256'] });
    expect(claims).toMatchObject({ email, purpose: 'signup_email_verified' });
    expect(claims.jti).toMatch(/^[0-9a-f-]{36}$/);
    expect(claims.exp - claims.iat).toBe(1800);
    // Different secret: never valid as a login token.
    expect(() => jwt.verify(verificationToken, config.jwtAccessSecret)).toThrow();
    await request(app).get('/api/v1/users/me').set('Authorization', `Bearer ${verificationToken}`).expect(401);

    expect(await otpRow(email)).toBeUndefined();
    const used = await verify({ email, code, purpose: 'signup' }).expect(400);
    expect(used.body.error.code).toBe('OTP_NOT_FOUND');
  });

  it('keeps leading zeros (the code is a string)', async () => {
    const email = newEmail();
    await pool.query(
      `INSERT INTO email_otps (email, purpose, code_hash, expires_at) VALUES ($1, 'signup', $2, now() + interval '10 minutes')`,
      [email, hashCode('000042')],
    );
    const wrong = await verify({ email, code: '420000', purpose: 'signup' }).expect(400);
    expect(wrong.body.error.code).toBe('INVALID_OTP');
    await verify({ email, code: '000042', purpose: 'signup' }).expect(200);
  });

  it('returns INVALID_OTP with attempts left, then 429 OTP_LOCKED on the 5th wrong code', async () => {
    const email = newEmail();
    await send({ email, purpose: 'signup' }).expect(200);
    const code = lastCodeFor(email);
    const wrong = otherCode(code);

    for (const left of [4, 3, 2, 1]) {
      const res = await verify({ email, code: wrong, purpose: 'signup' }).expect(400);
      expect(res.body.error).toEqual({
        code: 'INVALID_OTP',
        message: `Incorrect code. ${left} attempt${left === 1 ? '' : 's'} left.`,
        fields: { code: 'Incorrect code' },
      });
      expect((await otpRow(email)).attempts).toBe(5 - left);
    }

    const locked = await verify({ email, code: wrong, purpose: 'signup' }).expect(429);
    expect(locked.body.error).toEqual({ code: 'OTP_LOCKED', message: 'Too many wrong attempts. Request a new code.' });
    expect(await otpRow(email)).toBeUndefined();

    // The right code no longer works either.
    const dead = await verify({ email, code, purpose: 'signup' }).expect(400);
    expect(dead.body.error.code).toBe('OTP_NOT_FOUND');
  });

  it('returns 410 OTP_EXPIRED for a code older than 10 minutes and deletes it', async () => {
    const email = newEmail();
    await send({ email, purpose: 'signup' }).expect(200);
    await pool.query(`UPDATE email_otps SET expires_at = now() - interval '1 second' WHERE email = $1`, [email]);

    const res = await verify({ email, code: lastCodeFor(email), purpose: 'signup' }).expect(410);
    expect(res.body.error).toEqual({
      code: 'OTP_EXPIRED',
      message: 'This code has expired. Tap "Resend code" to get a new one.',
    });
    expect(await otpRow(email)).toBeUndefined();
  });

  it('returns 400 OTP_NOT_FOUND when no code was requested', async () => {
    const res = await verify({ email: newEmail(), code: '123456', purpose: 'signup' }).expect(400);
    expect(res.body.error).toEqual({
      code: 'OTP_NOT_FOUND',
      message: 'No code was requested for this email. Tap "Resend code".',
    });
  });

  it.each([['12345'], ['1234567'], ['12a456'], [123456], [null]])(
    'returns 400 VALIDATION_ERROR with fields.code for code %p',
    async (code) => {
      const res = await verify({ email: newEmail(), code, purpose: 'signup' }).expect(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(res.body.error.fields).toEqual({ code: 'Enter the 6-digit code' });
    },
  );
});

describe('A3 POST /api/v1/auth/register with email verification', () => {
  it('send -> verify -> register: 201 with isVerified true, and the token is used up', async () => {
    const email = newEmail();
    const token = await verifiedToken(email);
    const body = registerBody({ email, emailVerificationToken: token });

    const res = await register(body).expect(201);
    expect(res.body.data.user).toMatchObject({ email, isVerified: true });
    const { jti } = jwt.decode(token);
    const used = await pool.query('SELECT email FROM used_verification_tokens WHERE jti = $1', [jti]);
    expect(used.rows).toEqual([{ email }]);

    const again = await register(body).expect(403);
    expect(again.body.error).toEqual({
      code: 'EMAIL_NOT_VERIFIED',
      message: 'This verification was already used. Please verify your email again.',
    });
  });

  const sign = (payload, opts = {}, secret = config.otp.verifySecret) =>
    jwt.sign(payload, secret, { expiresIn: 1800, jwtid: crypto.randomUUID(), ...opts });

  it.each([
    ['missing', () => undefined],
    ['empty', () => ''],
    ['not a string', () => 12345],
    ['garbage', () => 'not-a-token'],
    ['signed with another secret', (e) => sign({ email: e, purpose: 'signup_email_verified' }, {}, 'x'.repeat(40))],
    ['signed with the access-token secret', (e) => sign({ email: e, purpose: 'signup_email_verified' }, {}, config.jwtAccessSecret)],
    ['for a wrong purpose', (e) => sign({ email: e, purpose: 'password_reset' })],
    ['for a different email', () => sign({ email: 'someone.else@example.com', purpose: 'signup_email_verified' })],
    ['without a jti', (e) => jwt.sign({ email: e, purpose: 'signup_email_verified' }, config.otp.verifySecret, { expiresIn: 1800 })],
    ['expired AND forged', (e) => sign({ email: e, purpose: 'signup_email_verified' }, { expiresIn: -10 }, 'x'.repeat(40))],
  ])('returns 403 EMAIL_NOT_VERIFIED for a token %s and creates nothing', async (_, makeToken) => {
    const email = newEmail();
    const body = registerBody({ email, emailVerificationToken: makeToken(email) });
    if (body.emailVerificationToken === undefined) delete body.emailVerificationToken;

    const res = await register(body).expect(403);
    expect(res.body.error).toEqual({
      code: 'EMAIL_NOT_VERIFIED',
      message: 'Please verify your email with the code we sent before registering.',
    });
    const { rowCount } = await pool.query('SELECT 1 FROM accounts WHERE email = $1', [email]);
    expect(rowCount).toBe(0);
  });

  it('returns 403 VERIFICATION_EXPIRED for a token past its 30 minutes', async () => {
    const email = newEmail();
    const token = sign({ email, purpose: 'signup_email_verified' }, { expiresIn: -1 });
    const res = await register(registerBody({ email, emailVerificationToken: token })).expect(403);
    expect(res.body.error).toEqual({
      code: 'VERIFICATION_EXPIRED',
      message: 'Your email verification has expired. Please verify again.',
    });
  });

  it('accepts the token when the body email differs only in case and spaces', async () => {
    const email = newEmail();
    const token = await verifiedToken(email);
    await register(registerBody({ email: `  ${email.toUpperCase()} `, emailVerificationToken: token })).expect(201);
  });

  it('a rejected registration does not use up the token', async () => {
    const email = newEmail();
    const token = await verifiedToken(email);
    const { jti } = jwt.decode(token);
    const contactsFail = registerBody({ email, emailVerificationToken: token, emergencyContacts: [] });
    await register(contactsFail).expect(422);
    const used = await pool.query('SELECT 1 FROM used_verification_tokens WHERE jti = $1', [jti]);
    expect(used.rowCount).toBe(0);
    await register(registerBody({ email, emailVerificationToken: token })).expect(201);
  });
});

describe('otp-cleanup job', () => {
  it('removes stale codes, send log rows and used tokens, and keeps fresh ones', async () => {
    await pool.query('TRUNCATE email_otps, email_otp_sends, used_verification_tokens');
    await pool.query(
      `INSERT INTO email_otps (email, code_hash, expires_at) VALUES
         ('old@example.com', $1, now() - interval '1 minute'),
         ('new@example.com', $1, now() + interval '5 minutes')`,
      [hashCode('123456')],
    );
    await pool.query(
      `INSERT INTO email_otp_sends (email, sent_at) VALUES
         ('old@example.com', now() - interval '2 hours'), ('new@example.com', now())`,
    );
    await pool.query(
      `INSERT INTO used_verification_tokens (jti, email, used_at) VALUES
         ($1, 'old@example.com', now() - interval '2 days'), ($2, 'new@example.com', now())`,
      [crypto.randomUUID(), crypto.randomUUID()],
    );

    const result = await runOtpCleanup(undefined, { log: () => {} });
    expect(result).toEqual({ sends: 1, otps: 1, usedTokens: 1 });
    for (const table of ['email_otps', 'email_otp_sends', 'used_verification_tokens']) {
      const { rows } = await pool.query(`SELECT email FROM ${table}`);
      expect({ table, rows }).toEqual({ table, rows: [{ email: 'new@example.com' }] });
    }
  });
});

// Last: the IP limiter keeps its counters for the rest of this file.
describe('IP rate limit on send', () => {
  afterAll(() => setRateLimitInTests(false));

  it('returns 429 TOO_MANY_REQUESTS after 20 requests per IP per hour (every request counts)', async () => {
    setRateLimitInTests(true);
    for (let i = 0; i < 20; i += 1) {
      await send({ email: 'bad', purpose: 'signup' }).expect(400);
    }
    const res = await send({ email: newEmail(), purpose: 'signup' }).expect(429);
    expect(res.body.error).toEqual({ code: 'TOO_MANY_REQUESTS', message: 'Too many requests. Please try again later.' });
    // verify is not limited by it
    const v = await verify({ email: newEmail(), code: '123456', purpose: 'signup' }).expect(400);
    expect(v.body.error.code).toBe('OTP_NOT_FOUND');
  });
});
