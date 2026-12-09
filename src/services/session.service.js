'use strict';

/**
 * Refresh-token rotation (spec section 3), app and web. A used or revoked token presented
 * again = theft: the whole family is revoked (401 REFRESH_TOKEN_REUSED).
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

async function revokeFamily(executor, familyId) {
  await executor.query(
    'UPDATE refresh_tokens SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL',
    [familyId],
  );
}

/** A7 / W4 */
async function rotateRefreshToken({ refreshToken, client, userAgent, ip }) {
  const tokenHash = tokenService.sha256Hex(refreshToken);

  // Returns an outcome instead of throwing, so revocations on a failed refresh are committed.
  const outcome = await db.withTransaction(async (tx) => {
    // FOR UPDATE: a parallel refresh with the same token waits, then counts as reuse.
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

    // Unknown, or a token of the other client type.
    if (!row || row.client !== client) return { error: ERROR_CODES.REFRESH_TOKEN_INVALID };

    // Before expiry: a rotated token is a theft signal even when expired.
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

/** A8 / W5. Unknown tokens are ignored: logout always succeeds. */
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

/** A6: sign the account out everywhere. */
async function revokeAllForAccount(accountId, executor = db) {
  await executor.query(
    'UPDATE refresh_tokens SET revoked_at = now() WHERE account_id = $1 AND revoked_at IS NULL',
    [accountId],
  );
}

module.exports = { rotateRefreshToken, revokeByToken, revokeAllForAccount, revokeFamily };
