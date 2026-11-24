'use strict';

/**
 * Internal webhooks, mounted at /webhooks (outside /api/v1, never called by the app).
 *
 * PLACEHOLDERS until the real SMS provider / payment gateways are chosen: both use a simple
 * shared secret in the X-Webhook-Secret header and a generic JSON body. Replace each with
 * the provider's real signature check and payload format (e.g. Twilio's
 * X-Twilio-Signature, JazzCash/Easypaisa's hash fields).
 */

const crypto = require('node:crypto');
const { Router } = require('express');
const { z } = require('zod');
const config = require('../config');
const validate = require('../middleware/validate');
const AppError = require('../utils/AppError');
const ERROR_CODES = require('../utils/errorCodes');
const { GUID_REGEX } = require('../validators/common');
const { sendSuccess } = require('../utils/response');
const alertsService = require('../services/alerts.service');
const paymentService = require('../services/payment.service');
const { gatewayName } = require('../services/payments');

const router = Router();

const notFound = () => new AppError(404, ERROR_CODES.NOT_FOUND, 'The requested resource was not found.');

/** Shared-secret check (constant time). No secret configured = the route does not exist. */
function requireWebhookSecret(getSecret) {
  return (req, res, next) => {
    const expected = getSecret();
    if (!expected) throw notFound();
    const given = String(req.get('x-webhook-secret') || '');
    const a = crypto.createHash('sha256').update(given).digest();
    const b = crypto.createHash('sha256').update(expected).digest();
    if (!crypto.timingSafeEqual(a, b)) {
      throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Invalid webhook secret.');
    }
    next();
  };
}

// ------------------------------------------------------------------ SMS delivery reports
// PLACEHOLDER body: { providerMsgId, status: 'delivered' | 'undelivered' }

const smsStatusBody = z.object({
  providerMsgId: z.string().trim().min(1, 'providerMsgId is required').max(100),
  status: z.enum(['delivered', 'undelivered'], { error: 'Status must be delivered or undelivered' }),
});

router.post(
  '/sms-status',
  requireWebhookSecret(() => config.sms.webhookSecret),
  validate({ body: smsStatusBody }),
  async (req, res) => {
    const updated = await alertsService.applyDeliveryReport(req.body.providerMsgId, req.body.status);
    if (!updated) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Unknown message id.');
    return sendSuccess(res, null);
  },
);

// ------------------------------------------------------------------ payment callbacks
// PLACEHOLDER for gateways that confirm asynchronously (payment left 'pending' by C18).
// TODO: replace with the real gateway's callback format + signature verification.
// Body: { paymentId, status: 'success' | 'failed', gatewayRef?, failureReason? }

const paymentCallbackBody = z.object({
  paymentId: z.string().trim().regex(GUID_REGEX, 'paymentId must be a UUID').transform((s) => s.toLowerCase()),
  status: z.enum(['success', 'failed'], { error: 'Status must be success or failed' }),
  gatewayRef: z.string().trim().max(100).nullish(),
  failureReason: z.string().trim().max(255).nullish(),
});

router.post(
  '/payments/:gateway',
  (req, res, next) => (req.params.gateway === gatewayName ? next() : next(notFound())),
  requireWebhookSecret(() => config.payments.webhookSecret),
  validate({ body: paymentCallbackBody }),
  async (req, res) => {
    const { paymentId, status, gatewayRef, failureReason } = req.body;
    const { rowCount } = await require('../db').query('SELECT 1 FROM payments WHERE id = $1', [paymentId]);
    if (rowCount === 0) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Unknown payment.');
    // Already finished payments are left alone, so gateway retries are harmless.
    await paymentService.finalizePayment(paymentId, { status, gatewayRef, failureReason });
    return sendSuccess(res, null);
  },
);

module.exports = router;
