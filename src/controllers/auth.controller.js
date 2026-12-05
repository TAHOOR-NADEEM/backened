'use strict';

const authService = require('../services/auth.service');
const sessionService = require('../services/session.service');
const passwordResetService = require('../services/passwordReset.service');
const emailOtpService = require('../services/emailOtp.service');
const { requestMeta } = require('../services/token.service');
const { sendSuccess } = require('../utils/response');

// A1 POST /auth/login
async function login(req, res) {
  const result = await authService.login(req.body, requestMeta(req));
  return sendSuccess(res, result);
}

// A2 POST /auth/check-email
async function checkEmail(req, res) {
  const available = await authService.isEmailAvailable(req.body.email);
  return sendSuccess(res, { available });
}

// A3 POST /auth/register
async function register(req, res) {
  const result = await authService.register(req.body, requestMeta(req));
  return sendSuccess(res, result, { status: 201 });
}

// POST /auth/email-otp/send (email OTP handoff)
async function sendEmailOtp(req, res) {
  const result = await emailOtpService.sendCode(req.body);
  return sendSuccess(res, result);
}

// POST /auth/email-otp/verify (email OTP handoff)
async function verifyEmailOtp(req, res) {
  const result = await emailOtpService.verifyCode(req.body);
  return sendSuccess(res, result);
}

// A7 POST /auth/refresh
async function refresh(req, res) {
  const { tokens } = await sessionService.rotateRefreshToken({
    refreshToken: req.body.refreshToken,
    client: 'mobile',
    ...requestMeta(req),
  });
  return sendSuccess(res, { tokens });
}

// A8 POST /auth/logout
async function logout(req, res) {
  await sessionService.revokeByToken({
    refreshToken: req.body.refreshToken,
    accountId: req.auth.accountId,
  });
  return sendSuccess(res, null);
}

// A4 POST /auth/forgot-password (always 200)
async function forgotPassword(req, res) {
  const result = await passwordResetService.requestReset(req.body);
  return sendSuccess(res, result);
}

// A5 GET /auth/reset-password/validate?token=
async function validateResetToken(req, res) {
  const token = typeof req.query.token === 'string' ? req.query.token.trim() : null;
  const result = await passwordResetService.validateToken(token);
  return sendSuccess(res, result);
}

// A6 POST /auth/reset-password
async function resetPassword(req, res) {
  const result = await passwordResetService.resetPassword(req.body);
  return sendSuccess(res, result);
}

module.exports = {
  login,
  checkEmail,
  register,
  sendEmailOtp,
  verifyEmailOtp,
  refresh,
  logout,
  forgotPassword,
  validateResetToken,
  resetPassword,
};
