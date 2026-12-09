'use strict';

/**
 * /webhooks (outside /api/v1). PLACEHOLDER: shared secret in X-Webhook-Secret and a generic
 * body; replace with the real gateway's signature check and payload once one is chosen.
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

// Async payment result for a payment C18 left 'pending'.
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
