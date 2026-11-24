'use strict';

/**
 * Daily subscription job (spec C14: "Run a daily job that sets expired once expiresAt
 * passes and charges renewals").
 *
 * While the payment gateway cannot bill renewals (mock: supportsRenewals = false):
 *   every active/cancelled subscription whose expires_at has passed -> 'expired'
 *   (auto_renew set to false). The user subscribes again by paying 299 (C18).
 *
 * With a gateway that supports renewals:
 *   - no auto-renew and ended -> 'expired'
 *   - auto-renew and ended    -> renewal due.
 *     TODO(real gateway): charge the renewal (stored card token / mandate) and extend the
 *     period; until that exists these are only logged and stay 'active'.
 *
 * Exported so tests can run it directly; scheduled in jobs/index.js (server only).
 */

const db = require('../db');
const paymentGateway = require('../services/payments');

/**
 * @param {{ query: Function }} [executor]
 * @param {{ log?: (msg: string) => void, supportsRenewals?: boolean }} [opts]
 *   supportsRenewals defaults to the configured gateway; tests can override it.
 * @returns {Promise<{ expired: number, renewalsDue: number }>}
 */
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
