'use strict';

const { Router } = require('express');
const healthRoutes = require('./health.routes');
const authRoutes = require('./auth.routes');
const usersRoutes = require('./users.routes');
const alertsRoutes = require('./alerts.routes');
const evidenceRoutes = require('./evidence.routes');
const walletRoutes = require('./wallet.routes');
const webRoutes = require('./web.routes');

// Everything here is mounted under /api/v1 in app.js.
// Upcoming (spec section 9): webAuth, users, alerts, evidence, wallet, subscription, payments.
const router = Router();

router.use('/health', healthRoutes);
router.use('/auth', authRoutes);
router.use('/users', usersRoutes);
router.use('/alerts', alertsRoutes);
router.use('/evidence', evidenceRoutes);
router.use('/wallet', walletRoutes.wallet);
router.use('/subscription', walletRoutes.subscription);
router.use('/payments', walletRoutes.payments);
router.use('/web', webRoutes);

module.exports = router;
