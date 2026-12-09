'use strict';

/**
 * One-time proof that an email was verified with a code (email OTP handoff, Dec 2026).
 *
 *   sign(email, flow?)          -> JWT issued by the verify endpoint (30 min).
 *   check(token, email, flow?)  -> verified payload, or 403 EMAIL_NOT_VERIFIED /
 *                                  VERIFICATION_EXPIRED. Called by A3 / W2 before their transaction.
 *   assertUnused(verified)      -> 403 EMAIL_NOT_VERIFIED if the token was already used, so a
 *                                  reused token is refused before the 409 EMAIL_TAKEN check.
 *   consume(client, verified)   -> records the jti in used_verification_tokens inside the A3
 *                                  transaction, so a token creates at most one account.
 *
 * flow = the OTP purpose: 'signup' (app, A3, POST /auth/email-otp/verify) or 'ngo_signup'
 * (web portal, W2, POST /web/auth/ngo/signup/verify-otp). Each flow has its own token purpose
 * claim, so an app token cannot register an NGO and an NGO token cannot register an app user.
 *
 * Signed with EMAIL_VERIFY_SECRET, which config requires to differ from JWT_ACCESS_SECRET,
 * so this token can never be used as an access token (and vice versa).
 */

const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const config = require('../config');
const db = require('../db');
const AppError = require('../utils/AppError');
const ERROR_CODES = require('../utils/errorCodes');

// Token "purpose" claim per OTP flow. 'signup_email_verified' is the original app value.
const TOKEN_PURPOSES = Object.freeze({
  signup: 'signup_email_verified',
  ngo_signup: 'ngo_signup_email_verified',
});

function tokenPurpose(flow) {
  const purpose = TOKEN_PURPOSES[flow];
  if (!purpose) throw new Error(`Unknown email verification flow "${flow}"`);
  return purpose;
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOT_VERIFIED_MESSAGE = 'Please verify your email with the code we sent before registering.';
const ALREADY_USED_MESSAGE = 'This verification was already used. Please verify your email again.';

const notVerified = (message = NOT_VERIFIED_MESSAGE) =>
  new AppError(403, ERROR_CODES.EMAIL_NOT_VERIFIED, message);

/** @param {string} email normalised (trimmed, lower-cased) */
function sign(email, flow = 'signup') {
  return jwt.sign({ email, purpose: tokenPurpose(flow) }, config.otp.verifySecret, {
    algorithm: 'HS256',
    expiresIn: config.otp.verificationTokenSeconds,
    jwtid: crypto.randomUUID(),
  });
}

/**
 * @param {unknown} token  body.emailVerificationToken
 * @param {string} email   body.email, already normalised by the validator
 * @param {'signup'|'ngo_signup'} [flow]
 * @returns {{ email: string, jti: string }}
 */
function check(token, email, flow = 'signup') {
  const expectedPurpose = tokenPurpose(flow);
  if (typeof token !== 'string' || token.length === 0) throw notVerified();

  let payload;
  try {
    // The signature is checked before the expiry, so only genuine tokens get VERIFICATION_EXPIRED.
    payload = jwt.verify(token, config.otp.verifySecret, { algorithms: ['HS256'] });
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      // The portal contract has no VERIFICATION_EXPIRED: an expired NGO token is "not verified".
      if (flow === 'ngo_signup') throw notVerified('Your email verification has expired. Please verify your email again.');
      throw new AppError(
        403,
        ERROR_CODES.VERIFICATION_EXPIRED,
        'Your email verification has expired. Please verify again.',
      );
    }
    throw notVerified();
  }

  if (
    !payload ||
    payload.purpose !== expectedPurpose ||
    payload.email !== email ||
    typeof payload.jti !== 'string' ||
    !UUID_RE.test(payload.jti)
  ) {
    throw notVerified();
  }
  return { email: payload.email, jti: payload.jti };
}

/** Fast, friendly check before A3's transaction; consume() still guards against races. */
async function assertUnused(verified) {
  const { rowCount } = await db.query('SELECT 1 FROM used_verification_tokens WHERE jti = $1', [verified.jti]);
  if (rowCount > 0) throw notVerified(ALREADY_USED_MESSAGE);
}

/**
 * Mark the token used. Must run inside the A3 transaction (client), so a failed
 * registration leaves the token usable and a successful one burns it.
 */
async function consume(client, verified) {
  try {
    await client.query('INSERT INTO used_verification_tokens (jti, email) VALUES ($1, $2)', [
      verified.jti,
      verified.email,
    ]);
  } catch (err) {
    if (err.code === '23505') {
      throw notVerified(ALREADY_USED_MESSAGE);
    }
    throw err;
  }
}

module.exports = { TOKEN_PURPOSES, sign, check, assertUnused, consume };
