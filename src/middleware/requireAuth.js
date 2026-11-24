'use strict';

const AppError = require('../utils/AppError');
const ERROR_CODES = require('../utils/errorCodes');
const { verifyAccessToken } = require('../services/token.service');

const ROLES = Object.freeze({ USER: 'user', NGO: 'ngo', ADMIN: 'admin' });

/**
 * Protect a route with a Bearer access token.
 *   missing / malformed / bad signature -> 401 INVALID_TOKEN
 *   valid signature but expired         -> 401 TOKEN_EXPIRED   (app refreshes + retries)
 *   role not in `roles`                 -> 403 FORBIDDEN
 * On success sets req.auth = { accountId, role, jti }.
 *
 * App routes: requireAuth([ROLES.USER]). Web routes: requireAuth([ROLES.NGO, ROLES.ADMIN]).
 * The 403 message tells the user where their account belongs (spec section 7).
 * @param {string[]} roles allowed roles
 */
function requireAuth(roles) {
  if (!Array.isArray(roles) || roles.length === 0) {
    throw new Error('requireAuth(roles) needs at least one role');
  }
  const allowed = new Set(roles);

  return (req, res, next) => {
    const header = req.get('authorization') || '';
    const match = /^Bearer ([A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+)$/.exec(header.trim());
    if (!match) {
      throw new AppError(401, ERROR_CODES.INVALID_TOKEN, 'Your session is not valid. Please log in again.');
    }

    const payload = verifyAccessToken(match[1]);

    if (!allowed.has(payload.role)) {
      const message =
        payload.role === ROLES.USER
          ? 'Please use the Cipher mobile app'
          : allowed.has(ROLES.USER) && allowed.size === 1
            ? 'Please use the Cipher web portal'
            : 'You do not have access to this feature.';
      throw new AppError(403, ERROR_CODES.FORBIDDEN, message);
    }

    req.auth = { accountId: payload.sub, role: payload.role, jti: payload.jti };
    next();
  };
}

module.exports = { requireAuth, ROLES };
