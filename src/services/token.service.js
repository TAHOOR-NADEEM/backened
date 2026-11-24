'use strict';

/**
 * Access + refresh tokens (spec section 3).
 *   Access:  JWT HS256, 15 min, claims sub, role, iat, exp, jti.
 *   Refresh: random 64 bytes (hex). Only its SHA-256 hash is stored in refresh_tokens.
 *            All tokens from one login share a family_id (rotation / reuse detection).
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

/** @param {{ id: string, role: 'user'|'ngo'|'admin' }} account */
function signAccessToken(account) {
  return jwt.sign({ role: account.role }, config.jwtAccessSecret, {
    algorithm: JWT_ALGORITHM,
    expiresIn: ACCESS_TOKEN_TTL_SEC,
    subject: account.id,
    jwtid: crypto.randomUUID(),
  });
}

/**
 * Verify an access token.
 * Valid signature but past exp -> 401 TOKEN_EXPIRED (the app refreshes on this).
 * Anything else wrong -> 401 INVALID_TOKEN (the app logs out).
 * @returns {{ sub: string, role: string, jti: string, iat: number, exp: number }}
 */
function verifyAccessToken(token) {
  let payload;
  try {
    // jsonwebtoken checks the signature before exp, so TokenExpiredError
    // is only thrown for tokens we really signed.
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

/**
 * Create and store a refresh token. Returns the raw token (only ever sent to the client).
 * @param {{ query: Function }} db pool or transaction client
 * @param {{ accountId: string, client: 'mobile'|'web', familyId?: string, userAgent?: string|null, ip?: string|null }} opts
 */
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

/** Keep only values Postgres INET accepts; drop anything odd rather than fail the login. */
function normaliseIp(ip) {
  if (!ip || typeof ip !== 'string') return null;
  const value = ip.trim();
  return /^[0-9a-fA-F:.]+$/.test(value) ? value : null;
}

/**
 * Issue a full token pair. Without familyId a new family starts (login/register);
 * pass the old token's familyId when rotating (refresh).
 * Returns { accessToken, refreshToken, accessTokenExpiresIn }.
 */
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

/** Request metadata stored with the refresh token. */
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
