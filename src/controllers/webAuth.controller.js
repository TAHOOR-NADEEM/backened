'use strict';

const webAuthService = require('../services/webAuth.service');
const passwordResetService = require('../services/passwordReset.service');
const config = require('../config');
const emailOtpService = require('../services/emailOtp.service');
const { buildWebAccount, buildWelcome } = require('../services/webAccount.service');
const { requestMeta } = require('../services/token.service');
const { checkCertificateFile } = require('../middleware/upload');
const AppError = require('../utils/AppError');
const ERROR_CODES = require('../utils/errorCodes');
const { setRefreshCookie, clearRefreshCookie, readRefreshCookie } = require('../utils/refreshCookie');
const { sendSuccess } = require('../utils/response');

/** Put the refresh token in the cookie and answer { account, tokens } without it. */
function sendSession(res, { account, tokens, refreshToken }, status = 200) {
  setRefreshCookie(res, refreshToken);
  return sendSuccess(res, { account, tokens }, { status });
}

// W1 POST /web/auth/login
async function login(req, res) {
  return sendSession(res, await webAuthService.login(req.body, requestMeta(req)));
}

// W2 POST /web/auth/ngo/signup (NGO starts as pending_approval and is logged in)
async function ngoSignup(req, res) {
  let certificate = null;
  if (req.file) {
    const mime = await checkCertificateFile(req.file);
    certificate = { path: req.file.path, size: req.file.size, mime };
  }
  return sendSession(res, await webAuthService.ngoSignup(req.body, requestMeta(req), certificate), 201);
}

// W2a POST /web/auth/ngo/signup/send-otp -> { email, expiresIn, resendIn } (portal contract)
async function ngoSignupSendOtp(req, res) {
  const { email } = req.body;
  const sent = await emailOtpService.sendCode({ email, purpose: 'ngo_signup' });
  return sendSuccess(res, { email, expiresIn: sent.expiresIn, resendIn: sent.resendAfter });
}

// W2b POST /web/auth/ngo/signup/verify-otp -> { verificationToken, expiresIn } for W2
async function ngoSignupVerifyOtp(req, res) {
  const { email, otp } = req.body;
  const { verificationToken } = await emailOtpService.verifyCode({ email, code: otp, purpose: 'ngo_signup' });
  return sendSuccess(res, { verificationToken, expiresIn: config.otp.verificationTokenSeconds });
}

// W3 POST /web/auth/admin/signup
async function adminSignup(req, res) {
  return sendSession(res, await webAuthService.adminSignup(req.body, requestMeta(req)), 201);
}

// W4 POST /web/auth/refresh (cookie only, requires X-Client: cipher-web)
async function refresh(req, res) {
  try {
    const { tokens, account, refreshToken } = await webAuthService.refresh(readRefreshCookie(req), requestMeta(req));
    setRefreshCookie(res, refreshToken);
    return sendSuccess(res, { tokens, account });
  } catch (err) {
    // Any 401: the session is over, so make the browser forget the cookie too.
    if (err instanceof AppError && err.status === 401) clearRefreshCookie(res);
    throw err;
  }
}

// W5 POST /web/auth/logout (cookie)
async function logout(req, res) {
  await webAuthService.logout(readRefreshCookie(req));
  clearRefreshCookie(res);
  return sendSuccess(res, null);
}

// W6 GET /web/me (Bearer, ngo/admin)
async function me(req, res) {
  const account = await buildWebAccount(req.auth.accountId);
  if (!account) {
    throw new AppError(401, ERROR_CODES.INVALID_TOKEN, 'Your session is not valid. Please log in again.');
  }
  return sendSuccess(res, { account, welcome: await buildWelcome(account) });
}

// POST /web/auth/forgot-password: same as A4, client defaults to 'web' (always 200)
async function forgotPassword(req, res) {
  return sendSuccess(res, await passwordResetService.requestReset(req.body));
}

module.exports = {
  login, ngoSignup, ngoSignupSendOtp, ngoSignupVerifyOtp, adminSignup, refresh, logout, me, forgotPassword,
};
