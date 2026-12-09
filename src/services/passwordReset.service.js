'use strict';

/**
 * Forgot / reset password (spec section 3, A4-A6). Shared by app users, NGOs and admins.
 *
 *   A4 requestReset: random 32-byte token, only its SHA-256 hash stored, 30-minute expiry,
 *      older unused tokens of the account invalidated, link emailed. A repeat request within
 *      60 s of a still-usable link does nothing (same 200 answer), so double taps do not kill
 *      the link that was just emailed.
 *   A5 validateToken: { valid, email (masked), accountType } or 400 RESET_TOKEN_*.
 *   A6 resetPassword: new bcrypt hash, token marked used, ALL refresh tokens revoked,
 *      in one transaction.
 */

const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const db = require('../db');
const AppError = require('../utils/AppError');
const ERROR_CODES = require('../utils/errorCodes');
const { sha256Hex } = require('./token.service');
const { revokeAllForAccount } = require('./session.service');
const { sendEmail } = require('./email.service');
const { passwordResetEmail } = require('./emailTemplates');
const { resetPageUrl, audienceForRole } = require('../utils/resetPageUrl');

const RESET_TOKEN_TTL_MIN = 30;
// No new link while the newest one is younger than this. 0 in tests (they request links back to
// back); tests of the gap itself turn it on with setResendGapForTests().
let resendGapSec = process.env.NODE_ENV === 'test' ? 0 : 60;
function setResendGapForTests(seconds) {
  resendGapSec = seconds;
}
const BCRYPT_COST = 12;

const FORGOT_MESSAGE = 'If an account exists for this email, a reset link has been sent.';
const RESET_DONE_MESSAGE = 'Password updated. Please log in again.';

const tokenInvalid = () =>
  new AppError(400, ERROR_CODES.RESET_TOKEN_INVALID, 'This reset link is not valid. Please request a new one.');
const tokenExpired = () =>
  new AppError(400, ERROR_CODES.RESET_TOKEN_EXPIRED, 'This reset link has expired. Please request a new one.');

/** "ayesha@cipher.pk" -> "a***@cipher.pk" */
function maskEmail(email) {
  const at = email.lastIndexOf('@');
  if (at < 1) return '***';
  return `${email[0]}***${email.slice(at)}`;
}

/** App users get the app reset page, NGO / admin accounts the portal's (by role, not by client). */
function buildResetLink(rawToken, role) {
  const url = new URL(resetPageUrl({ audience: audienceForRole(role) }));
  url.searchParams.set('token', rawToken);
  return url.toString();
}

/**
 * A4. Always resolves with the same message (no account discovery).
 * Disabled accounts get no email.
 */
async function requestReset({ email, client }) {
  const { rows } = await db.query(
    'SELECT id, email, role, status FROM accounts WHERE lower(email) = $1',
    [email],
  );
  const account = rows[0];
  if (!account || account.status === 'disabled') return { message: FORGOT_MESSAGE };

  const rawToken = crypto.randomBytes(32).toString('hex');

  const created = await db.withTransaction(async (tx) => {
    // Serialise requests of one account, so two quick taps cannot both pass the gap check.
    await tx.query('SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE', [account.id]);
    if (resendGapSec > 0) {
      const recent = await tx.query(
        `SELECT 1 FROM password_reset_tokens
          WHERE account_id = $1 AND used_at IS NULL AND expires_at > now()
            AND created_at > now() - make_interval(secs => $2)`,
        [account.id, resendGapSec],
      );
      // The link emailed moments ago stays the valid one; no second email.
      if (recent.rowCount > 0) return false;
    }
    // Only the newest unused token per account stays valid.
    await tx.query(
      'UPDATE password_reset_tokens SET used_at = now() WHERE account_id = $1 AND used_at IS NULL',
      [account.id],
    );
    await tx.query(
      `INSERT INTO password_reset_tokens (account_id, token_hash, expires_at)
       VALUES ($1, $2, now() + make_interval(mins => $3))`,
      [account.id, sha256Hex(rawToken), RESET_TOKEN_TTL_MIN],
    );
    return true;
  });
  if (!created) return { message: FORGOT_MESSAGE };

  const resetMail = passwordResetEmail({
    link: buildResetLink(rawToken, account.role),
    forAppUser: client === 'mobile' && account.role === 'user',
    ttlMinutes: RESET_TOKEN_TTL_MIN,
  });

  // Not awaited: SMTP can take seconds, and a slower answer for real accounts would
  // reveal which emails exist. Delivery problems are logged, never shown to the caller.
  sendEmail({ to: account.email, ...resetMail }).catch((err) => {
    console.error(`[password-reset] failed to send reset email: ${err.message}`);
  });

  return { message: FORGOT_MESSAGE };
}

/** Look up a raw token; throws RESET_TOKEN_INVALID / RESET_TOKEN_EXPIRED. */
async function findUsableToken(executor, rawToken, { lock = false } = {}) {
  if (!rawToken || typeof rawToken !== 'string') throw tokenInvalid();
  const { rows } = await executor.query(
    `SELECT prt.id, prt.account_id, prt.used_at, prt.expires_at <= now() AS expired,
            a.email, a.role
       FROM password_reset_tokens prt
       JOIN accounts a ON a.id = prt.account_id
      WHERE prt.token_hash = $1
      ${lock ? 'FOR UPDATE OF prt' : ''}`,
    [sha256Hex(rawToken)],
  );
  const row = rows[0];
  if (!row || row.used_at) throw tokenInvalid();
  if (row.expired) throw tokenExpired();
  return row;
}

/** A5 */
async function validateToken(rawToken) {
  const row = await findUsableToken(db, rawToken);
  return { valid: true, email: maskEmail(row.email), accountType: row.role };
}

/** A6 */
async function resetPassword({ token, newPassword }) {
  // Check first so an invalid link answers fast, without paying for a bcrypt hash.
  await findUsableToken(db, token);
  const passwordHash = await bcrypt.hash(newPassword, BCRYPT_COST);

  return db.withTransaction(async (tx) => {
    // Re-check under a row lock: two submits of the same link cannot both succeed.
    const row = await findUsableToken(tx, token, { lock: true });
    await tx.query('UPDATE accounts SET password_hash = $1, updated_at = now() WHERE id = $2', [
      passwordHash,
      row.account_id,
    ]);
    await tx.query('UPDATE password_reset_tokens SET used_at = now() WHERE id = $1', [row.id]);
    await revokeAllForAccount(row.account_id, tx);
    return { message: RESET_DONE_MESSAGE, accountType: row.role };
  });
}

module.exports = {
  FORGOT_MESSAGE,
  RESET_DONE_MESSAGE,
  RESET_TOKEN_TTL_MIN,
  maskEmail,
  buildResetLink,
  requestReset,
  validateToken,
  resetPassword,
  setResendGapForTests,
};
