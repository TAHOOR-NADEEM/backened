'use strict';

/**
 * Refresh-token sessions (spec section 3 "Rotation and reuse detection").
 * Shared by the app (A7 /auth/refresh, A8 /auth/logout) and the web portal
 * (W4 /web/auth/refresh, W5 /web/auth/logout, which read the token from the cipher_rt cookie).
 *
 * Rules:
 *  1. Every refresh marks the old token used and returns a brand-new pair in the SAME family.
 *  2. A used or revoked token presented again = theft: revoke the whole family,
 *     401 REFRESH_TOKEN_REUSED.
 *  3. Logout revokes the presented token's family. Password reset revokes every token of
 *     the account (revokeAllForAccount).
 *  4. Each refresh re-checks the account: disabled -> 401 ACCOUNT_DISABLED.
 */

const db = require('../db');
const AppError = require('../utils/AppError');
const ERROR_CODES = require('../utils/errorCodes');
const tokenService = require('./token.service');

const SESSION_ENDED = 'Your session has ended. Please log in again.';

const ERRORS = {
  [ERROR_CODES.REFRESH_TOKEN_INVALID]: () => new AppError(401, ERROR_CODES.REFRESH_TOKEN_INVALID, SESSION_ENDED),
  [ERROR_CODES.REFRESH_TOKEN_EXPIRED]: () => new AppError(401, ERROR_CODES.REFRESH_TOKEN_EXPIRED, SESSION_ENDED),
  [ERROR_CODES.REFRESH_TOKEN_REUSED]: () => new AppError(401, ERROR_CODES.REFRESH_TOKEN_REUSED, SESSION_ENDED),
  [ERROR_CODES.ACCOUNT_DISABLED]: () =>
    new AppError(401, ERROR_CODES.ACCOUNT_DISABLED, 'Your account has been disabled. Please contact support.'),
};

/** Revoke every not-yet-revoked token in a family. */
async function revokeFamily(executor, familyId) {
  await executor.query(
    'UPDATE refresh_tokens SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL',
    [familyId],
  );
}

/**
 * A7 / W4: exchange a refresh token for a new pair.
 * @param {{ refreshToken: string, client: 'mobile'|'web', userAgent?: string|null, ip?: string|null }} opts
 * @returns {Promise<{ account: { id: string, role: string }, tokens: object }>}
 */
async function rotateRefreshToken({ refreshToken, client, userAgent, ip }) {
  const tokenHash = tokenService.sha256Hex(refreshToken);

  // The transaction returns an outcome instead of throwing, so that revocations
  // done for a failed refresh (reuse / disabled) are committed, not rolled back.
  const outcome = await db.withTransaction(async (tx) => {
    // FOR UPDATE: a second, parallel refresh with the same token waits here, then sees
    // used_at set and is treated as reuse. Two refreshes can never both succeed.
    const { rows } = await tx.query(
      `SELECT rt.id, rt.account_id, rt.family_id, rt.client,
              rt.used_at, rt.revoked_at, rt.expires_at <= now() AS expired,
              a.role, a.status
         FROM refresh_tokens rt
         JOIN accounts a ON a.id = rt.account_id
        WHERE rt.token_hash = $1
          FOR UPDATE OF rt`,
      [tokenHash],
    );
    const row = rows[0];

    // Unknown, or a token from the other client type (web cookie sent to the app endpoint).
    if (!row || row.client !== client) return { error: ERROR_CODES.REFRESH_TOKEN_INVALID };

    // Checked before expiry: an old, already-rotated token is a theft signal even if expired.
    if (row.used_at || row.revoked_at) {
      await revokeFamily(tx, row.family_id);
      return { error: ERROR_CODES.REFRESH_TOKEN_REUSED };
    }

    if (row.expired) return { error: ERROR_CODES.REFRESH_TOKEN_EXPIRED };

    if (row.status === 'disabled') {
      await revokeFamily(tx, row.family_id);
      return { error: ERROR_CODES.ACCOUNT_DISABLED };
    }

    await tx.query('UPDATE refresh_tokens SET used_at = now() WHERE id = $1', [row.id]);

    const account = { id: row.account_id, role: row.role, status: row.status };
    const tokens = await tokenService.issueTokens(tx, account, {
      client,
      familyId: row.family_id,
      userAgent,
      ip,
    });
    return { account, tokens };
  });

  if (outcome.error) throw ERRORS[outcome.error]();
  return outcome;
}

/**
 * A8 / W5: revoke the family of the presented refresh token.
 * Unknown tokens (or tokens of another account, when accountId is given) are ignored:
 * logout always succeeds because the client clears its data anyway.
 * @param {{ refreshToken?: string|null, accountId?: string }} opts
 */
async function revokeByToken({ refreshToken, accountId }) {
  if (!refreshToken) return;
  const params = [tokenService.sha256Hex(refreshToken)];
  let sql = `UPDATE refresh_tokens SET revoked_at = now()
              WHERE revoked_at IS NULL
                AND family_id = (SELECT family_id FROM refresh_tokens WHERE token_hash = $1`;
  if (accountId) {
    params.push(accountId);
    sql += ' AND account_id = $2';
  }
  sql += ')';
  await db.query(sql, params);
}

/** Password reset (A6): sign the account out everywhere. */
async function revokeAllForAccount(accountId, executor = db) {
  await executor.query(
    'UPDATE refresh_tokens SET revoked_at = now() WHERE account_id = $1 AND revoked_at IS NULL',
    [accountId],
  );
}

module.exports = { rotateRefreshToken, revokeByToken, revokeAllForAccount, revokeFamily };
