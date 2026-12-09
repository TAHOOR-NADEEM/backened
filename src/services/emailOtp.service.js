'use strict';

/**
 * Email OTP before sign-up (email OTP handoff, Dec 2026).
 * purpose 'signup': app sign-up (POST /auth/email-otp/send + /verify, then A3).
 * purpose 'ngo_signup': web portal NGO sign-up (POST /web/auth/ngo/signup/send-otp +
 * /verify-otp, then W2). Same rules for both; codes and tokens are kept per purpose, the
 * 5-sends-per-15-minutes limit counts all sends to an email. The verify errors differ per
 * flow: the app keeps the handoff's codes, the NGO flow follows the portal's API_CONTRACT.md
 * (user decision, Dec 2026), see VERIFY_ERRORS.
 *
 *   sendCode   POST /auth/email-otp/send:   6-digit code from crypto.randomInt, only its
 *              HMAC-SHA256 (OTP_SECRET) stored, one live code per email + purpose (a new
 *              code replaces the old one), 60 s between sends, 5 sends per email per 15 min
 *              (429 with Retry-After).
 *   verifyCode POST /auth/email-otp/verify: constant-time compare, 5 wrong tries lock the
 *              code, a correct code is deleted (works once) and returns a verification
 *              token for A3 (see emailVerificationToken.service).
 *
 * The plain code is never logged, returned or stored. (EMAIL_MODE=console prints emails in
 * the dev terminal: that is the dev "inbox", not a log.)
 */

const crypto = require('node:crypto');
const config = require('../config');
const db = require('../db');
const AppError = require('../utils/AppError');
const ERROR_CODES = require('../utils/errorCodes');
const emailService = require('./email.service');
const { signupOtpEmail } = require('./emailTemplates');
const verificationToken = require('./emailVerificationToken.service');
const { emailTaken } = require('./auth.service');

const hashCode = (code) => crypto.createHmac('sha256', config.otp.secret).update(code).digest('hex');
const sameHash = (a, b) => crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
const newCode = () => String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');

const tooMany = (message, retryAfter) =>
  new AppError(429, ERROR_CODES.TOO_MANY_REQUESTS, message, undefined, { retryAfter });

const attemptsLeft = (left) => `Incorrect code. ${left} attempt${left === 1 ? '' : 's'} left.`;
const RESEND_HINT = 'Tap "Resend code" to get a new one.';

/** Verify errors per flow: the app's (email OTP handoff) and the portal's (API_CONTRACT.md). */
const VERIFY_ERRORS = {
  signup: {
    not_found: () =>
      new AppError(400, ERROR_CODES.OTP_NOT_FOUND, 'No code was requested for this email. Tap "Resend code".'),
    expired: () => new AppError(410, ERROR_CODES.OTP_EXPIRED, `This code has expired. ${RESEND_HINT}`),
    locked: () => new AppError(429, ERROR_CODES.OTP_LOCKED, 'Too many wrong attempts. Request a new code.'),
    wrong: (left) => new AppError(400, ERROR_CODES.INVALID_OTP, attemptsLeft(left), { code: 'Incorrect code' }),
  },
  ngo_signup: {
    // "expired or no code" share one answer in the portal contract.
    not_found: () => new AppError(400, ERROR_CODES.OTP_EXPIRED, `This code has expired. ${RESEND_HINT}`),
    expired: () => new AppError(400, ERROR_CODES.OTP_EXPIRED, `This code has expired. ${RESEND_HINT}`),
    locked: () =>
      new AppError(400, ERROR_CODES.OTP_ATTEMPTS_EXCEEDED, 'Too many wrong attempts. Request a new code.'),
    wrong: (left) => new AppError(400, ERROR_CODES.OTP_INVALID, attemptsLeft(left), { otp: attemptsLeft(left) }),
  },
};

/**
 * @param {{ email: string, purpose: 'signup'|'ngo_signup' }} input  email already normalised
 * @returns {Promise<{ message: string, expiresIn: number, resendAfter: number }>}
 */
async function sendCode({ email, purpose }) {
  const { ttlSeconds, resendSeconds, sendsPerEmail, sendsWindowSeconds } = config.otp;
  const code = newCode();
  const codeHash = hashCode(code);

  await db.withTransaction(async (client) => {
    // Serialise sends for one email, so two quick taps cannot both pass the 60 s check.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`email-otp:${purpose}:${email}`]);

    const taken = await client.query('SELECT 1 FROM accounts WHERE lower(email) = $1', [email]);
    if (taken.rowCount > 0) throw emailTaken();

    const prev = await client.query(
      `SELECT extract(epoch FROM sent_at + make_interval(secs => $3) - now())::float AS wait
         FROM email_otps WHERE email = $1 AND purpose = $2`,
      [email, purpose, resendSeconds],
    );
    if (prev.rows[0] && prev.rows[0].wait > 0) {
      throw tooMany('Please wait a minute before requesting another code.', prev.rows[0].wait);
    }

    // Seconds until the oldest send in the window drops out (only when the window is full).
    const recent = await client.query(
      `SELECT count(*)::int AS n,
              extract(epoch FROM min(sent_at) + make_interval(secs => $2) - now())::float AS wait
         FROM email_otp_sends
        WHERE email = $1 AND sent_at > now() - make_interval(secs => $2)`,
      [email, sendsWindowSeconds],
    );
    if (recent.rows[0].n >= sendsPerEmail) {
      throw tooMany('Too many codes requested. Please try again in 15 minutes.', recent.rows[0].wait);
    }

    await client.query(
      `INSERT INTO email_otps (email, purpose, code_hash, attempts, sent_at, expires_at)
       VALUES ($1, $2, $3, 0, now(), now() + make_interval(secs => $4))
       ON CONFLICT (email, purpose) DO UPDATE
         SET code_hash = EXCLUDED.code_hash, attempts = 0,
             sent_at = EXCLUDED.sent_at, expires_at = EXCLUDED.expires_at`,
      [email, purpose, codeHash, ttlSeconds],
    );
    await client.query('INSERT INTO email_otp_sends (email) VALUES ($1)', [email]);
  });

  try {
    await emailService.sendEmail({ to: email, ...signupOtpEmail({ code, ttlMinutes: Math.round(ttlSeconds / 60) }) });
  } catch (err) {
    // Only the email and error codes: never the code or the message body.
    console.error(`[email-otp] send failed for ${email}: ${err.code || 'ERROR'} ${err.responseCode || ''}`.trim());
    // Remove this code only (a newer one from a later request stays).
    await db.query('DELETE FROM email_otps WHERE email = $1 AND purpose = $2 AND code_hash = $3', [
      email,
      purpose,
      codeHash,
    ]);
    throw new AppError(502, ERROR_CODES.EMAIL_SEND_FAILED, "We couldn't send the email right now. Please try again.");
  }

  return {
    message: 'A verification code has been sent to your email.',
    expiresIn: ttlSeconds,
    resendAfter: resendSeconds,
  };
}

/**
 * @param {{ email: string, code: string, purpose: 'signup'|'ngo_signup' }} input  email already normalised
 * @returns {Promise<{ verificationToken: string }>}
 */
async function verifyCode({ email, code, purpose }) {
  const { maxAttempts } = config.otp;

  // The outcome is returned (not thrown) so attempt counts and deletions are committed.
  const outcome = await db.withTransaction(async (client) => {
    const { rows } = await client.query(
      `SELECT code_hash, attempts, expires_at <= now() AS expired
         FROM email_otps WHERE email = $1 AND purpose = $2
          FOR UPDATE`,
      [email, purpose],
    );
    const otp = rows[0];
    if (!otp) return { kind: 'not_found' };

    const remove = () =>
      client.query('DELETE FROM email_otps WHERE email = $1 AND purpose = $2', [email, purpose]);

    if (otp.expired) {
      await remove();
      return { kind: 'expired' };
    }

    if (!sameHash(hashCode(code), otp.code_hash)) {
      const attempts = otp.attempts + 1;
      if (attempts >= maxAttempts) {
        await remove();
        return { kind: 'locked' };
      }
      await client.query('UPDATE email_otps SET attempts = $3 WHERE email = $1 AND purpose = $2', [
        email,
        purpose,
        attempts,
      ]);
      return { kind: 'wrong', left: maxAttempts - attempts };
    }

    await remove(); // a code works once
    return { kind: 'ok' };
  });

  if (outcome.kind !== 'ok') throw VERIFY_ERRORS[purpose][outcome.kind](outcome.left);
  return { verificationToken: verificationToken.sign(email, purpose) };
}

module.exports = { sendCode, verifyCode, hashCode };
