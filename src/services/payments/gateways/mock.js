'use strict';

/**
 * Mock payment gateway (PAYMENT_GATEWAY=mock). Charges nothing. Rules, so the frontend can
 * test every Payment screen (only card payments are enabled right now):
 *   cardLast4 0000 -> declined (failed)
 *   cardLast4 9999 -> gateway outage (throws -> 502 GATEWAY_ERROR)
 *   anything else  -> success
 * The accountNumber rules (ending 0000 / 9999) apply to JazzCash/Easypaisa if they are
 * switched on again (validators/payments.validators.js ENABLED_METHODS).
 * Tests can override the outcome with setMockCharge().
 */

const crypto = require('node:crypto');

const DECLINED_REASON = 'Payment declined by provider. Please try another method.';

let override = null; // (request) => result | Promise | throws

const endsWith = (value, digits) => typeof value === 'string' && value.endsWith(digits);

async function charge(request) {
  if (override) return override(request);

  const { accountNumber, cardLast4 } = request;
  if (endsWith(accountNumber, '9999') || cardLast4 === '9999') {
    throw new Error('mock gateway outage');
  }
  if (endsWith(accountNumber, '0000') || cardLast4 === '0000') {
    return { status: 'failed', gatewayRef: `mock_${crypto.randomUUID()}`, failureReason: DECLINED_REASON };
  }
  return { status: 'success', gatewayRef: `mock_${crypto.randomUUID()}` };
}

/** Tests only. */
function setMockCharge(fn) {
  override = fn;
}

// The mock cannot charge a stored card later, so auto-renewals cannot be billed:
// subscriptions simply expire at expiresAt (see jobs/subscriptionExpiry.js).
const supportsRenewals = false;

module.exports = { name: 'mock', charge, setMockCharge, DECLINED_REASON, supportsRenewals };
