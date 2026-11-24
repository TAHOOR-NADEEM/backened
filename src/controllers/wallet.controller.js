'use strict';

const { z } = require('zod');
const { buildWallet } = require('../services/wallet.service');
const subscriptionService = require('../services/subscription.service');
const paymentService = require('../services/payment.service');
const { paymentBody, idempotencyKeyHeader } = require('../validators/payments.validators');
const { sendSuccess } = require('../utils/response');

// C13 GET /wallet
async function getWallet(req, res) {
  return sendSuccess(res, { wallet: await buildWallet(req.auth.accountId) });
}

// C14 GET /subscription
async function getSubscription(req, res) {
  return sendSuccess(res, { subscription: await subscriptionService.buildSubscription(req.auth.accountId) });
}

// C15 GET /subscription/plans
async function getPlans(req, res) {
  return sendSuccess(res, { plans: await subscriptionService.listPlans() });
}

// C16 POST /subscription/cancel
async function cancelSubscription(req, res) {
  return sendSuccess(res, await subscriptionService.cancel(req.auth.accountId));
}

// C17 POST /subscription/renew
async function renewSubscription(req, res) {
  return sendSuccess(res, await subscriptionService.renew(req.auth.accountId));
}

// C18 POST /payments (always 200 for a processed payment, also when declined)
async function createPayment(req, res) {
  const parsedKey = idempotencyKeyHeader.safeParse(req.get('idempotency-key'));
  if (!parsedKey.success) {
    // Report it like any other field error, keyed by the header name.
    throw new z.ZodError(parsedKey.error.issues.map((i) => ({ ...i, path: ['Idempotency-Key'] })));
  }
  const input = paymentBody.parse(req.body ?? {});
  return sendSuccess(res, await paymentService.createPayment(req.auth.accountId, input, parsedKey.data ?? null));
}

module.exports = {
  getWallet,
  getSubscription,
  getPlans,
  cancelSubscription,
  renewSubscription,
  createPayment,
};
