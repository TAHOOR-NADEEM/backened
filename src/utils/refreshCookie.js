'use strict';

/**
 * Web portal refresh token cookie (spec section 7 "Web token handling").
 * The refresh token is ONLY ever sent in this cookie, never in a JSON body.
 *
 *   cipher_rt=<token>; HttpOnly; SameSite=Strict; Path=/api/v1/web/auth; Max-Age=604800
 *
 * Secure is set only when NODE_ENV=production. Browsers refuse to store Secure cookies
 * from plain http://, so in development (http://localhost:5000 called from
 * http://localhost:5173) the cookie would silently disappear and every page load would
 * log the user out. Production must run on HTTPS, where Secure is on.
 */

const config = require('../config');

const COOKIE_NAME = 'cipher_rt';
const COOKIE_PATH = `${config.apiPrefix}/web/auth`;
const MAX_AGE_SEC = 7 * 24 * 60 * 60; // 604800, same as the web refresh token lifetime

const baseOptions = () => ({
  httpOnly: true,
  sameSite: 'strict',
  secure: config.isProduction,
  path: COOKIE_PATH,
});

function setRefreshCookie(res, refreshToken) {
  res.cookie(COOKIE_NAME, refreshToken, { ...baseOptions(), maxAge: MAX_AGE_SEC * 1000 });
}

/** Max-Age=0 tells the browser to delete it now. */
function clearRefreshCookie(res) {
  res.cookie(COOKIE_NAME, '', { ...baseOptions(), maxAge: 0 });
}

function readRefreshCookie(req) {
  const value = req.cookies?.[COOKIE_NAME];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

module.exports = { COOKIE_NAME, COOKIE_PATH, MAX_AGE_SEC, setRefreshCookie, clearRefreshCookie, readRefreshCookie };
