'use strict';

/**
 * Charges nothing. cardLast4 (or accountNumber ending) 0000 -> declined, 9999 -> outage (502),
 * anything else -> success.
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

const supportsRenewals = false;

module.exports = { name: 'mock', charge, setMockCharge, DECLINED_REASON, supportsRenewals };
