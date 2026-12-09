'use strict';

/**
 * Subscription (C14-C17). Status: none | active | cancelled (access until expiresAt) | expired.
 * While the gateway cannot bill renewals, auto-renew does not keep a period alive: it expires
 * at expiresAt and the user pays again.
 */

const db = require('../db');
const AppError = require('../utils/AppError');
const ERROR_CODES = require('../utils/errorCodes');
const { toMoney, toIso } = require('../utils/mapper');
const paymentGateway = require('./payments');

const NONE = Object.freeze({
  status: 'none',
  planId: null,
  planName: null,
  price: null,
  startedAt: null,
  expiresAt: null,
  autoRenew: false,
});

const renewalsBilled = () => paymentGateway.supportsRenewals;

/** An ended period already reads as expired before the daily job runs. */
function effectiveStatus(row, now = new Date()) {
  const ended = row.expires_at && row.expires_at <= now;
  const runningStatus = row.status === 'active' || row.status === 'cancelled';
  if (ended && runningStatus && !(row.auto_renew && renewalsBilled())) return 'expired';
  return row.status;
}

function toSubscription(row) {
  if (!row || row.status === 'none') return { ...NONE };
  const status = effectiveStatus(row);
  return {
    status,
    planId: row.plan_id ?? null,
    planName: row.plan_name ?? null,
    price: toMoney(row.price),
    startedAt: toIso(row.started_at),
    expiresAt: toIso(row.expires_at),
    // An expired subscription never renews by itself.
    autoRenew: status === 'expired' ? false : row.auto_renew,
  };
}

const SUBSCRIPTION_SQL = `
  SELECT s.status, s.plan_id, p.name AS plan_name, s.price, s.started_at, s.expires_at, s.auto_renew
    FROM subscriptions s
    LEFT JOIN subscription_plans p ON p.id = s.plan_id
   WHERE s.user_id = $1`;

async function buildSubscription(userId, executor = db) {
  const { rows } = await executor.query(SUBSCRIPTION_SQL, [userId]);
  return toSubscription(rows[0]);
}

/** C15 */
async function listPlans() {
  const { rows } = await db.query(
    `SELECT id, name, price, currency, duration_days, duration_label, benefits
       FROM subscription_plans WHERE is_active ORDER BY price, id`,
  );
  return rows.map(toPlan);
}

const toPlan = (row) => ({
  id: row.id,
  name: row.name,
  price: toMoney(row.price),
  currency: row.currency.trim(),
  durationDays: row.duration_days,
  durationLabel: row.duration_label,
  benefits: Array.isArray(row.benefits) ? row.benefits : [],
});

/** C18 sends no planId: premium_monthly, else the cheapest active plan. */
async function getPurchasablePlan(executor = db) {
  const { rows } = await executor.query(
    `SELECT id, name, price, currency, duration_days, duration_label, benefits
       FROM subscription_plans WHERE is_active
      ORDER BY (id = 'premium_monthly') DESC, price, id
      LIMIT 1`,
  );
  return rows[0] ? toPlan(rows[0]) : null;
}

async function lockRow(tx, userId) {
  await tx.query(`INSERT INTO subscriptions (user_id, status) VALUES ($1, 'none') ON CONFLICT DO NOTHING`, [userId]);
  const { rows } = await tx.query(
    'SELECT status, expires_at, auto_renew FROM subscriptions WHERE user_id = $1 FOR UPDATE',
    [userId],
  );
  return rows[0];
}

/** C16: active -> cancelled. */
async function cancel(userId) {
  return db.withTransaction(async (tx) => {
    const row = await lockRow(tx, userId);
    if (effectiveStatus(row) !== 'active') {
      throw new AppError(409, ERROR_CODES.NOT_ACTIVE, 'You do not have an active subscription to cancel.');
    }
    await tx.query(
      `UPDATE subscriptions SET status = 'cancelled', auto_renew = FALSE, updated_at = now() WHERE user_id = $1`,
      [userId],
    );
    return { subscription: await buildSubscription(userId, tx) };
  });
}

/** C17: cancelled -> active. Expired: 409 SUBSCRIPTION_EXPIRED; never subscribed: 409 NOT_ACTIVE. */
async function renew(userId) {
  return db.withTransaction(async (tx) => {
    const row = await lockRow(tx, userId);
    const status = effectiveStatus(row);
    if (status === 'expired') {
      throw new AppError(
        409,
        ERROR_CODES.SUBSCRIPTION_EXPIRED,
        'Your subscription has expired. Please subscribe again.',
      );
    }
    if (status === 'none') {
      throw new AppError(409, ERROR_CODES.NOT_ACTIVE, 'You do not have a subscription to renew.');
    }
    await tx.query(
      `UPDATE subscriptions SET status = 'active', auto_renew = TRUE, updated_at = now() WHERE user_id = $1`,
      [userId],
    );
    return { subscription: await buildSubscription(userId, tx) };
  });
}

/** After a successful payment (in its transaction). Paying during a running period adds the days on top. */
async function activatePaidPeriod(tx, userId, plan) {
  const row = await lockRow(tx, userId);
  const running = row.expires_at && row.expires_at > new Date() && ['active', 'cancelled'].includes(row.status);
  await tx.query(
    `UPDATE subscriptions
        SET status = 'active',
            plan_id = $2,
            price = $3,
            started_at = CASE WHEN $5 THEN COALESCE(started_at, now()) ELSE now() END,
            expires_at = (CASE WHEN $5 THEN expires_at ELSE now() END) + make_interval(days => $4),
            auto_renew = TRUE,
            updated_at = now()
      WHERE user_id = $1`,
    [userId, plan.id, plan.price, plan.durationDays, Boolean(running)],
  );
}

module.exports = {
  NONE,
  toSubscription,
  effectiveStatus,
  buildSubscription,
  listPlans,
  getPurchasablePlan,
  cancel,
  renew,
  activatePaidPeriod,
};
