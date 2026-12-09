'use strict';

/**
 * Access: JWT HS256, 15 min. Refresh: 64 random bytes, only the SHA-256 hash stored;
 * tokens from one login share a family_id (reuse detection).
 */

const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const config = require('../config');
const AppError = require('../utils/AppError');
const ERROR_CODES = require('../utils/errorCodes');

const ACCESS_TOKEN_TTL_SEC = 900;
const REFRESH_TOKEN_TTL_SEC = {
  mobile: 30 * 24 * 60 * 60, // 30 days
  web: 7 * 24 * 60 * 60, // 7 days
};
const JWT_ALGORITHM = 'HS256';

const sha256Hex = (value) => crypto.createHash('sha256').update(value).digest('hex');

function signAccessToken(account) {
  return jwt.sign({ role: account.role }, config.jwtAccessSecret, {
    algorithm: JWT_ALGORITHM,
    expiresIn: ACCESS_TOKEN_TTL_SEC,
    subject: account.id,
    jwtid: crypto.randomUUID(),
  });
}

/** Expired -> 401 TOKEN_EXPIRED (app refreshes); anything else -> 401 INVALID_TOKEN (app logs out). */
function verifyAccessToken(token) {
  let payload;
  try {
    // The signature is checked before exp, so TokenExpiredError means a genuine token.
    payload = jwt.verify(token, config.jwtAccessSecret, { algorithms: [JWT_ALGORITHM] });
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      throw new AppError(401, ERROR_CODES.TOKEN_EXPIRED, 'Your session has expired. Please sign in again.');
    }
    throw invalidToken();
  }
  if (
    !payload || typeof payload !== 'object' ||
    typeof payload.sub !== 'string' || typeof payload.role !== 'string' ||
    typeof payload.jti !== 'string'
  ) {
    throw invalidToken();
  }
  return payload;
}

function invalidToken() {
  return new AppError(401, ERROR_CODES.INVALID_TOKEN, 'Your session is not valid. Please log in again.');
}

/** Stores the hash; returns the raw token. */
async function createRefreshToken(db, { accountId, client, familyId, userAgent, ip }) {
  const ttl = REFRESH_TOKEN_TTL_SEC[client];
  if (!ttl) throw new Error(`Unknown refresh token client "${client}"`);

  const raw = crypto.randomBytes(64).toString('hex');
  await db.query(
    `INSERT INTO refresh_tokens (account_id, family_id, token_hash, client, user_agent, ip_address, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(secs => $7))`,
    [
      accountId,
      familyId || crypto.randomUUID(),
      sha256Hex(raw),
      client,
      userAgent ? String(userAgent).slice(0, 255) : null,
      normaliseIp(ip),
      ttl,
    ],
  );
  return raw;
}

/** Drop values INET would reject rather than fail the login. */
function normaliseIp(ip) {
  if (!ip || typeof ip !== 'string') return null;
  const value = ip.trim();
  return /^[0-9a-fA-F:.]+$/.test(value) ? value : null;
}

/** Without familyId a new family starts (login); pass it when rotating. */
async function issueTokens(db, account, { client, userAgent, ip, familyId }) {
  const refreshToken = await createRefreshToken(db, {
    accountId: account.id,
    client,
    familyId,
    userAgent,
    ip,
  });
  return {
    accessToken: signAccessToken(account),
    refreshToken,
    accessTokenExpiresIn: ACCESS_TOKEN_TTL_SEC,
  };
}

function requestMeta(req) {
  return { userAgent: req.get('user-agent') || null, ip: req.ip || null };
}

module.exports = {
  ACCESS_TOKEN_TTL_SEC,
  REFRESH_TOKEN_TTL_SEC,
  JWT_ALGORITHM,
  sha256Hex,
  signAccessToken,
  verifyAccessToken,
  createRefreshToken,
  issueTokens,
  requestMeta,
};
