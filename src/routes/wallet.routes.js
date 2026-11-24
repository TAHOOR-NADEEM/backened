'use strict';

/**
 * Wallet (C13), subscription (C14-C17) and payments (C18).
 * Each router is mounted under /api/v1 in routes/index.js. App users only.
 */

const { Router } = require('express');
const c = require('../controllers/wallet.controller');
const { requireAuth, ROLES } = require('../middleware/requireAuth');

const appUser = requireAuth([ROLES.USER]);

const wallet = Router();
wallet.use(appUser);
wallet.get('/', c.getWallet); // C13

const subscription = Router();
subscription.use(appUser);
subscription.get('/', c.getSubscription); // C14
subscription.get('/plans', c.getPlans); // C15
subscription.post('/cancel', c.cancelSubscription); // C16
subscription.post('/renew', c.renewSubscription); // C17

const payments = Router();
payments.use(appUser);
payments.post('/', c.createPayment); // C18

module.exports = { wallet, subscription, payments };
