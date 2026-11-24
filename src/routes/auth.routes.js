'use strict';

const { Router } = require('express');
const authController = require('../controllers/auth.controller');
const validate = require('../middleware/validate');
const { loginLimiter, forgotPasswordLimiter } = require('../middleware/rateLimit');
const { requireAuth, ROLES } = require('../middleware/requireAuth');
const v = require('../validators/auth.validators');

// Mounted at /api/v1/auth
const router = Router();

router.post('/login', loginLimiter, validate({ body: v.loginBody }), authController.login); // A1
router.post('/check-email', validate({ body: v.checkEmailBody }), authController.checkEmail); // A2
router.post('/register', validate({ body: v.registerBody }), authController.register); // A3
router.post(
  '/forgot-password',
  forgotPasswordLimiter,
  validate({ body: v.forgotPasswordBody }),
  authController.forgotPassword,
); // A4
router.get('/reset-password/validate', authController.validateResetToken); // A5
router.post('/reset-password', validate({ body: v.resetPasswordBody }), authController.resetPassword); // A6
router.post('/refresh', validate({ body: v.refreshTokenBody }), authController.refresh); // A7
router.post(
  '/logout',
  requireAuth([ROLES.USER]),
  validate({ body: v.refreshTokenBody }),
  authController.logout,
); // A8

module.exports = router;
