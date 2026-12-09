'use strict';

/**
 * C18: pending payments row -> gateway charge -> finalizePayment (one transaction).
 * Declined = normal 200; gateway crash = 502. Same Idempotency-Key + user returns the first
 * result; an advisory lock makes parallel double taps wait instead of racing.
 */

const db = require('../db');
const AppError = require('../utils/AppError');
const ERROR_CODES = require('../utils/errorCodes');
const { toMoney } = require('../utils/mapper');
const gateway = require('./payments');
const { buildWallet } = require('./wallet.service');
const subscriptionService = require('./subscription.service');

const METHOD_LABELS = { jazzcash: 'JazzCash', easypaisa: 'Easypaisa', card: 'Card' };
const GATEWAY_DOWN_MESSAGE = 'The payment service is not available right now. Please try again later.';

const paisa = (amount) => Math.round(Number(amount) * 100);

const toPayment = (row) => ({
  paymentId: row.id,
  status: row.status,
  amount: toMoney(row.amount),
  method: row.method,
  failureReason: row.failure_reason ?? null,
});

async function paymentResponse(userId, paymentRow) {
  const [wallet, subscription] = await Promise.all([
    buildWallet(userId),
    subscriptionService.buildSubscription(userId),
  ]);
  return { payment: toPayment(paymentRow), wallet, subscription };
}

async function loadPayment(executor, paymentId) {
  const { rows } = await executor.query('SELECT * FROM payments WHERE id = $1', [paymentId]);
  return rows[0];
}

/** Apply a gateway result. Safe to call twice (C18 + webhook): only 'pending' payments change. */
async function finalizePayment(paymentId, result) {
  return db.withTransaction(async (tx) => {
    const { rows } = await tx.query('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [paymentId]);
    const p = rows[0];
    if (!p || p.status !== 'pending') return false;

    const label = METHOD_LABELS[p.method] ?? p.method;
    const amount = toMoney(p.amount);

    if (result.status === 'pending') {
      // Async gateway: the final answer arrives on POST /webhooks/payments/:gateway.
      await tx.query('UPDATE payments SET gateway_ref = COALESCE($1, gateway_ref) WHERE id = $2', [
        result.gatewayRef ?? null,
        p.id,
      ]);
      return true;
    }

    if (result.status === 'success') {
      if (p.purpose === 'wallet_top_up') {
        await tx.query('INSERT INTO wallets (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [p.user_id]);
        await tx.query('SELECT 1 FROM wallets WHERE user_id = $1 FOR UPDATE', [p.user_id]);
        await tx.query('UPDATE wallets SET balance = balance + $1, updated_at = now() WHERE user_id = $2', [
          amount,
          p.user_id,
        ]);
        await tx.query(
          `INSERT INTO wallet_transactions (user_id, type, amount, status, method, description, payment_id)
           VALUES ($1, 'top_up', $2, 'success', $3, $4, $5)`,
          [p.user_id, amount, p.method, `Wallet top-up via ${label}`, p.id],
        );
      } else {
        const plan = await subscriptionService.getPurchasablePlan(tx);
        if (!plan) throw new Error('No active subscription plan to activate');
        await subscriptionService.activatePaidPeriod(tx, p.user_id, { ...plan, price: amount });
        // History row only: paid via the gateway, not the wallet, so the balance is unchanged.
        await tx.query(
          `INSERT INTO wallet_transactions (user_id, type, amount, status, method, description, payment_id)
           VALUES ($1, 'subscription', $2, 'success', $3, $4, $5)`,
          [p.user_id, -amount, p.method, `${plan.name} subscription via ${label}`, p.id],
        );
      }
      await tx.query(
        `UPDATE payments SET status = 'success', gateway_ref = $1, failure_reason = NULL, completed_at = now()
          WHERE id = $2`,
        [result.gatewayRef ?? null, p.id],
      );
      return true;
    }

    // Declined: no money moved, but the attempt is shown on the wallet screen.
    const isTopUp = p.purpose === 'wallet_top_up';
    await tx.query(
      `INSERT INTO wallet_transactions (user_id, type, amount, status, method, description, payment_id)
       VALUES ($1, $2, $3, 'failed', $4, $5, $6)`,
      [
        p.user_id,
        isTopUp ? 'top_up' : 'subscription',
        isTopUp ? amount : -amount,
        p.method,
        `${label} payment declined`,
        p.id,
      ],
    );
    await tx.query(
      `UPDATE payments SET status = 'failed', gateway_ref = $1, failure_reason = $2, completed_at = now()
        WHERE id = $3`,
      [result.gatewayRef ?? null, (result.failureReason || 'The payment was declined.').slice(0, 255), p.id],
    );
    return true;
  });
}

async function processPayment(userId, input, idempotencyKey) {
  if (idempotencyKey) {
    const { rows } = await db.query('SELECT * FROM payments WHERE user_id = $1 AND idempotency_key = $2', [
      userId,
      idempotencyKey,
    ]);
    if (rows[0]) return paymentResponse(userId, rows[0]);
  }

  if (input.purpose === 'subscription') {
    const plan = await subscriptionService.getPurchasablePlan();
    if (!plan) {
      throw new AppError(409, ERROR_CODES.NOT_ACTIVE, 'No subscription plan is available right now.');
    }
    if (paisa(input.amount) !== paisa(plan.price)) {
      throw new AppError(
        409,
        ERROR_CODES.AMOUNT_MISMATCH,
        `The amount does not match the plan price (Rs. ${plan.price}). Please refresh and try again.`,
        { amount: `Must be ${plan.price}` },
      );
    }
  }

  const { rows: [payment] } = await db.query(
    `INSERT INTO payments (user_id, idempotency_key, purpose, method, amount, status, account_number, card_last4)
     VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7)
     RETURNING *`,
    [userId, idempotencyKey, input.purpose, input.method, input.amount, input.accountNumber, input.cardLast4],
  );

  let result;
  try {
    result = await gateway.charge({
      paymentId: payment.id,
      amount: toMoney(payment.amount),
      currency: 'PKR',
      method: input.method,
      purpose: input.purpose,
      accountNumber: input.accountNumber,
      cardLast4: input.cardLast4,
      gatewayToken: input.gatewayToken, // passed through, never stored
    });
  } catch (err) {
    console.error(`[payments] ${gateway.gatewayName} failed for payment ${payment.id}: ${err.message}`);
    // Nothing was charged: close the attempt. A real async gateway would reconcile via its webhook.
    await db.query(
      `UPDATE payments SET status = 'failed', failure_reason = $1, completed_at = now()
        WHERE id = $2 AND status = 'pending'`,
      [GATEWAY_DOWN_MESSAGE, payment.id],
    );
    throw new AppError(502, ERROR_CODES.GATEWAY_ERROR, GATEWAY_DOWN_MESSAGE);
  }

  await finalizePayment(payment.id, result);
  return paymentResponse(userId, await loadPayment(db, payment.id));
}

/** C18 */
async function createPayment(userId, input, idempotencyKey) {
  if (!idempotencyKey) return processPayment(userId, input, null);

  const lockKey = `payment:${userId}:${idempotencyKey}`;
  const client = await db.pool.connect();
  let broken = false;
  try {
    await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [lockKey]);
    try {
      return await processPayment(userId, input, idempotencyKey);
    } finally {
      await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lockKey]).catch(() => {
        broken = true; // closing the connection also releases the lock
      });
    }
  } finally {
    client.release(broken);
  }
}

module.exports = { createPayment, finalizePayment, toPayment, paymentResponse, METHOD_LABELS };
