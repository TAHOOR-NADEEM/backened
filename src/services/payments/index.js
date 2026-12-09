'use strict';

/**
 * Gateway (PAYMENT_GATEWAY): charge() -> { status: success|failed|pending, gatewayRef, failureReason }.
 * Declined = 'failed'; crash or outage must throw (502). 'pending' is confirmed via the webhook.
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

/** Can the gateway bill renewals later? If not, every subscription expires at expiresAt. */
const supportsRenewals = gateway.supportsRenewals === true;

module.exports = { charge, gatewayName: gateway.name, supportsRenewals };
