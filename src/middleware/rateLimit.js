'use strict';

/**
 * Login, forgot-password, web login: 5 per 15 min per IP + email (spec section 3).
 * Logins count only failed attempts; forgot-password counts all (it always answers 200).
 * OTP send: 20 per IP per hour; per-email limits live in emailOtp.service.
 * Off in tests unless setRateLimitInTests(true).
 */

const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const config = require('../config');
const ERROR_CODES = require('../utils/errorCodes');
const { sendError } = require('../utils/response');

let enabledInTests = false;

function setRateLimitInTests(on) {
  enabledInTests = Boolean(on);
}

/** Client IP (IPv6 by /56) + normalised email. */
function ipEmailKey(req) {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  return `${ipKeyGenerator(req.ip || '')}|${email}`;
}

/** countSuccessful=false: responses below 400 do not count. */
function createIpEmailLimiter({
  windowMs = 15 * 60 * 1000,
  limit = 5,
  message = 'Too many attempts. Please wait 15 minutes and try again.',
  keyGenerator = ipEmailKey,
  countSuccessful = true,
} = {}) {
  return rateLimit({
    windowMs,
    limit,
    keyGenerator,
    skipSuccessfulRequests: !countSuccessful,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: () => config.isTest && !enabledInTests,
    handler: (req, res) => sendError(res, 429, ERROR_CODES.TOO_MANY_REQUESTS, message),
  });
}

const loginLimiter = createIpEmailLimiter({ countSuccessful: false });
const forgotPasswordLimiter = createIpEmailLimiter();
const webLoginLimiter = createIpEmailLimiter({ countSuccessful: false });
const emailOtpSendLimiter = createIpEmailLimiter({
  windowMs: 60 * 60 * 1000,
  limit: config.otp.sendsPerIpPerHour,
  message: 'Too many requests. Please try again later.',
  keyGenerator: (req) => ipKeyGenerator(req.ip || ''),
});

module.exports = {
  createIpEmailLimiter,
  loginLimiter,
  forgotPasswordLimiter,
  webLoginLimiter,
  emailOtpSendLimiter,
  setRateLimitInTests,
  ipEmailKey,
};
