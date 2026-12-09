'use strict';

/**
 * Web refresh token cookie (spec section 7); never sent in a JSON body.
 * Secure only in production: browsers drop Secure cookies over plain http (dev).
 */

const config = require('../config');

const COOKIE_NAME = 'cipher_rt';
const COOKIE_PATH = `${config.apiPrefix}/web/auth`;
const MAX_AGE_SEC = 7 * 24 * 60 * 60; // = refresh token lifetime

const baseOptions = () => ({
  httpOnly: true,
  sameSite: 'strict',
  secure: config.isProduction,
  path: COOKIE_PATH,
});

function setRefreshCookie(res, refreshToken) {
  res.cookie(COOKIE_NAME, refreshToken, { ...baseOptions(), maxAge: MAX_AGE_SEC * 1000 });
}

function clearRefreshCookie(res) {
  res.cookie(COOKIE_NAME, '', { ...baseOptions(), maxAge: 0 });
}

function readRefreshCookie(req) {
  const value = req.cookies?.[COOKIE_NAME];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

module.exports = { COOKIE_NAME, COOKIE_PATH, MAX_AGE_SEC, setRefreshCookie, clearRefreshCookie, readRefreshCookie };
