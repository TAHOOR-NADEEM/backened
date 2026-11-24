'use strict';

/**
 * Payment gateway, behind one function:
 *   charge({ paymentId, amount, currency, method, purpose, accountNumber, cardLast4, gatewayToken })
 *     -> { status: 'success' | 'failed' | 'pending', gatewayRef, failureReason }
 *
 * A declined payment is a normal answer (status 'failed' + failureReason shown to the user).
 * A crash, timeout or outage must THROW: C18 turns it into 502 GATEWAY_ERROR.
 * 'pending' = the gateway confirms later via POST /webhooks/payments/:gateway.
 *
 * Selected with PAYMENT_GATEWAY (default "mock"). To add JazzCash / Easypaisa / a card
 * gateway: create gateways/<name>.js exporting { name, charge }, register it below,
 * set PAYMENT_GATEWAY=<name>.
 */

const config = require('../../config');

const GATEWAYS = {
  mock: () => require('./gateways/mock'),
};

const CHARGE_TIMEOUT_MS = 15_000;

const factory = GATEWAYS[config.payments.gateway];
if (!factory) {
  throw new Error(
    `Unknown PAYMENT_GATEWAY "${config.payments.gateway}". Available: ${Object.keys(GATEWAYS).join(', ')}`,
  );
}
const gateway = factory();

/** Calls the gateway with a timeout. Throws on crash/timeout. */
async function charge(request) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`gateway timed out after ${CHARGE_TIMEOUT_MS} ms`)), CHARGE_TIMEOUT_MS);
  });
  try {
    const result = await Promise.race([gateway.charge(request), timeout]);
    if (!['success', 'failed', 'pending'].includes(result?.status)) {
      throw new Error(`gateway returned an unknown status "${result?.status}"`);
    }
    return {
      status: result.status,
      gatewayRef: result.gatewayRef ?? null,
      failureReason: result.status === 'failed' ? result.failureReason || 'The payment was declined.' : null,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Can this gateway bill an auto-renewal later (stored card token / mandate)?
 * false (mock): every subscription expires at expiresAt, even with autoRenew on,
 * and the user subscribes again with a new payment. A real gateway sets
 * supportsRenewals = true and implements renewal charging (TODO in the expiry job).
 */
const supportsRenewals = gateway.supportsRenewals === true;

module.exports = { charge, gatewayName: gateway.name, supportsRenewals };
