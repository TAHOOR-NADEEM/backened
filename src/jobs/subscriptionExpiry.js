'use strict';

/**
 * Daily: ended subscriptions -> 'expired'. With a gateway that supports renewals, auto-renew
 * periods are renewal due instead. TODO(real gateway): charge them; for now only logged.
 */

const db = require('../db');
const paymentGateway = require('../services/payments');

async function runSubscriptionExpiry(
  executor = db,
  { log = console.log, supportsRenewals = paymentGateway.supportsRenewals } = {},
) {
  const expired = await executor.query(
    `UPDATE subscriptions
        SET status = 'expired', auto_renew = FALSE, updated_at = now()
      WHERE status IN ('active', 'cancelled')
        AND expires_at IS NOT NULL
        AND expires_at <= now()
        AND ($1::boolean = FALSE OR auto_renew = FALSE)`,
    [supportsRenewals],
  );

  let renewalsDue = 0;
  if (supportsRenewals) {
    const due = await executor.query(
      `SELECT count(*)::int AS n FROM subscriptions
        WHERE status = 'active' AND auto_renew = TRUE AND expires_at IS NOT NULL AND expires_at <= now()`,
    );
    renewalsDue = due.rows[0].n;
  }

  log(`[job:subscription-expiry] expired ${expired.rowCount} subscription(s)`);
  if (renewalsDue > 0) {
    log(`[job:subscription-expiry] TODO: ${renewalsDue} auto-renewal(s) due but not charged yet`);
  }
  return { expired: expired.rowCount, renewalsDue };
}

module.exports = { runSubscriptionExpiry };
