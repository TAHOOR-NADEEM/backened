'use strict';

/**
 * Rate limiting for sensitive public endpoints (spec section 3):
 * POST /auth/login, /auth/forgot-password, /web/auth/login:
 * 5 attempts per 15 min per IP + email, then 429 TOO_MANY_REQUESTS.
 *
 * Logins count only FAILED attempts (wrong password, validation error, ...): a correct
 * login never uses up the limit, so users who log in often (e.g. after every app restart)
 * are never locked out, while password guessing still stops after 5 tries. Once blocked,
 * even the right password gets 429 until the window has passed.
 * Forgot-password counts every request, because it always answers 200.
 * POST /auth/email-otp/send and /web/auth/ngo/signup/send-otp: 20 per IP per hour (shared), every
 * request counts (the 60 s resend gap
 * and 5 per email per 15 minutes are enforced in emailOtp.service from the database).
 *
 * Disabled when NODE_ENV=test unless a test calls setRateLimitInTests(true).
 */

const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const config = require('../config');
const ERROR_CODES = require('../utils/errorCodes');
const { sendError } = require('../utils/response');

let enabledInTests = false;

/** Tests only: switch rate limiting on/off while NODE_ENV=test. */
function setRateLimitInTests(on) {
  enabledInTests = Boolean(on);
}

/** Key = client IP (IPv6 grouped by /56 subnet) + normalised email from the body. */
function ipEmailKey(req) {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  return `${ipKeyGenerator(req.ip || '')}|${email}`;
}

/**
 * Build a limiter. Every limiter has its own counter store.
 * @param {{ windowMs?: number, limit?: number, message?: string, keyGenerator?: Function,
 *           countSuccessful?: boolean }} [opts]
 *   countSuccessful=false: responses with status < 400 do not count towards the limit.
 */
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

// Shared instances so each endpoint keeps its own counters.
const loginLimiter = createIpEmailLimiter({ countSuccessful: false });
const forgotPasswordLimiter = createIpEmailLimiter(); // always 200, so every request counts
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
