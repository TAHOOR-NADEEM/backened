'use strict';

/**
 * One-time proof that an email was verified (30-min JWT, EMAIL_VERIFY_SECRET).
 * Each flow ('signup' / 'ngo_signup') has its own purpose claim, so tokens are not interchangeable.
 * consume() runs inside the sign-up transaction: a failed sign-up keeps the token usable.
 */

const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const config = require('../config');
const db = require('../db');
const AppError = require('../utils/AppError');
const ERROR_CODES = require('../utils/errorCodes');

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

function sign(email, flow = 'signup') {
  return jwt.sign({ email, purpose: tokenPurpose(flow) }, config.otp.verifySecret, {
    algorithm: 'HS256',
    expiresIn: config.otp.verificationTokenSeconds,
    jwtid: crypto.randomUUID(),
  });
}

/** -> { email, jti }, or 403 EMAIL_NOT_VERIFIED / VERIFICATION_EXPIRED. */
function check(token, email, flow = 'signup') {
  const expectedPurpose = tokenPurpose(flow);
  if (typeof token !== 'string' || token.length === 0) throw notVerified();

  let payload;
  try {
    // The signature is checked before the expiry, so only genuine tokens get VERIFICATION_EXPIRED.
    payload = jwt.verify(token, config.otp.verifySecret, { algorithms: ['HS256'] });
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      // The portal contract has no VERIFICATION_EXPIRED.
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

/** Early check, so a reused token gets 403 before 409 EMAIL_TAKEN; consume() still guards races. */
async function assertUnused(verified) {
  const { rowCount } = await db.query('SELECT 1 FROM used_verification_tokens WHERE jti = $1', [verified.jti]);
  if (rowCount > 0) throw notVerified(ALREADY_USED_MESSAGE);
}

/** Mark the token used, inside the sign-up transaction. */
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
