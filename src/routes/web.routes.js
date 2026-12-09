'use strict';

// /api/v1/web: NGO / admin portal. The cipher_rt cookie is scoped to /web/auth.

const { Router } = require('express');
const c = require('../controllers/webAuth.controller');
const validate = require('../middleware/validate');
const { ngoSignupUpload } = require('../middleware/upload');
const { requireAuth, ROLES } = require('../middleware/requireAuth');
const { webLoginLimiter, forgotPasswordLimiter, emailOtpSendLimiter } = require('../middleware/rateLimit');
const AppError = require('../utils/AppError');
const ERROR_CODES = require('../utils/errorCodes');
const v = require('../validators/webAuth.validators');

/** Simple CSRF guard on top of SameSite=Strict (spec W4). */
function requireWebClientHeader(req, res, next) {
  if (req.get('x-client') !== 'cipher-web') {
    throw new AppError(403, ERROR_CODES.FORBIDDEN, 'This request must come from the Cipher web portal.');
  }
  next();
}

const router = Router();

router.post('/auth/login', webLoginLimiter, validate({ body: v.webLoginBody }), c.login); // W1
// W2a / W2b: email OTP before W2
router.post(
  '/auth/ngo/signup/send-otp',
  emailOtpSendLimiter,
  validate({ body: v.ngoSignupSendOtpBody }),
  c.ngoSignupSendOtp,
);
router.post('/auth/ngo/signup/verify-otp', validate({ body: v.ngoSignupVerifyOtpBody }), c.ngoSignupVerifyOtp);
// W2
router.post('/auth/ngo/signup', ngoSignupUpload, validate({ body: v.ngoSignupBody }), c.ngoSignup);
router.post('/auth/admin/signup', validate({ body: v.adminSignupBody }), c.adminSignup); // W3
router.post('/auth/refresh', requireWebClientHeader, c.refresh); // W4
router.post('/auth/logout', c.logout); // W5
router.post(
  '/auth/forgot-password',
  forgotPasswordLimiter,
  validate({ body: v.webForgotPasswordBody }),
  c.forgotPassword,
); // A4 alias for the portal (spec section 3)

router.get('/me', requireAuth([ROLES.NGO, ROLES.ADMIN]), c.me); // W6

module.exports = router;
