'use strict';

const crypto = require('node:crypto');
const request = require('supertest');
const app = require('../src/app');
const config = require('../src/config');
const { pool } = require('../src/db');
const { signAccessToken } = require('../src/services/token.service');
const mockGateway = require('../src/services/payments/gateways/mock');
const { runSubscriptionExpiry } = require('../src/jobs/subscriptionExpiry');
const { registerUser, ISO_Z } = require('./helpers/fixtures');

const DECLINED = 'Payment declined by provider. Please try another method.';
const DAY = 24 * 60 * 60 * 1000;

const auth = (token) => ({ Authorization: `Bearer ${token}` });
const pay = (token, body, key) => {
  const r = request(app).post('/api/v1/payments').set(auth(token));
  if (key) r.set('Idempotency-Key', key);
  return r.send(body);
};
const getWallet = (token) => request(app).get('/api/v1/wallet').set(auth(token));
const getSub = (token) => request(app).get('/api/v1/subscription').set(auth(token));
const cancel = (token) => request(app).post('/api/v1/subscription/cancel').set(auth(token));
const renew = (token) => request(app).post('/api/v1/subscription/renew').set(auth(token));

const topUp = (extra = {}) => ({
  amount: 500, purpose: 'wallet_top_up', method: 'card',
  accountNumber: null, cardLast4: '4242', gatewayToken: 'tok_test', ...extra,
});
const subscribe = (extra = {}) => ({
  amount: 299, purpose: 'subscription', method: 'card', accountNumber: null, cardLast4: '4242', ...extra,
});

const expectError = (res, status, code) => {
  expect(res.status).toBe(status);
  expect(res.body.success).toBe(false);
  expect(res.body.error.code).toBe(code);
};

async function newUser() {
  const u = await registerUser(app);
  return { token: u.accessToken, id: u.user.id };
}
const count = async (sql, params) => Number((await pool.query(sql, params)).rows[0].n);

beforeEach(() => mockGateway.setMockCharge(null));

// ---------------------------------------------------------------- C13 / C14 / C15
describe('C13 GET /wallet, C14 GET /subscription, C15 GET /subscription/plans', () => {
  it('returns an empty wallet and status none for a new user', async () => {
    const u = await newUser();
    expect((await getWallet(u.token).expect(200)).body).toEqual({
      success: true,
      data: { wallet: { balance: 0, currency: 'PKR', transactions: [] } },
    });
    expect((await getSub(u.token).expect(200)).body.data).toEqual({
      subscription: {
        status: 'none', planId: null, planName: null, price: null, startedAt: null, expiresAt: null, autoRenew: false,
      },
    });
  });

  it('lists active plans with price as a number and benefits as an array', async () => {
    const u = await newUser();
    const res = await request(app).get('/api/v1/subscription/plans').set(auth(u.token)).expect(200);
    expect(res.body.data).toEqual({
      plans: [{
        id: 'premium_monthly',
        name: 'Cipher Premium',
        price: 299,
        currency: 'PKR',
        durationDays: 30,
        durationLabel: 'per month',
        benefits: ['Playlist creation', 'Offline video downloads', 'Ad-free playback'],
      }],
    });
  });

  it('shows the latest 50 transactions, newest first', async () => {
    const u = await newUser();
    await pool.query(
      `INSERT INTO wallet_transactions (user_id, type, amount, status, description, created_at)
       SELECT $1, 'top_up', 50, 'success', 'tx ' || g, now() - (g || ' minutes')::interval
         FROM generate_series(1, 55) g`,
      [u.id],
    );
    const { transactions } = (await getWallet(u.token)).body.data.wallet;
    expect(transactions).toHaveLength(50);
    expect(transactions[0].description).toBe('tx 1');
    expect(transactions[49].description).toBe('tx 50');
  });

  it.each(['/api/v1/wallet', '/api/v1/subscription', '/api/v1/subscription/plans'])(
    '%s rejects ngo/admin tokens with 403 FORBIDDEN',
    async (path) => {
      const token = signAccessToken({ id: crypto.randomUUID(), role: 'admin' });
      expectError(await request(app).get(path).set(auth(token)), 403, 'FORBIDDEN');
    },
  );
});

// ---------------------------------------------------------------- C18 top-up
describe('C18 POST /payments: wallet top-up', () => {
  it('success: credits the wallet and records a top_up transaction', async () => {
    const u = await newUser();
    const res = await pay(u.token, topUp()).expect(200);

    expect(Object.keys(res.body.data)).toEqual(['payment', 'wallet', 'subscription']);
    expect(res.body.data.payment).toEqual({
      paymentId: expect.any(String), status: 'success', amount: 500, method: 'card', failureReason: null,
    });
    expect(res.body.data.wallet.balance).toBe(500);
    expect(res.body.data.wallet.transactions).toEqual([{
      id: expect.any(String),
      type: 'top_up',
      amount: 500,
      status: 'success',
      method: 'card',
      description: 'Wallet top-up via Card',
      createdAt: expect.stringMatching(ISO_Z),
    }]);
    expect(res.body.data.subscription.status).toBe('none');

    const { rows: [p] } = await pool.query('SELECT * FROM payments WHERE id = $1', [res.body.data.payment.paymentId]);
    expect(p).toMatchObject({ status: 'success', account_number: null, card_last4: '4242' });
    expect(p.gateway_ref).toMatch(/^mock_/);
    expect(p.completed_at).toBeInstanceOf(Date);
    const { rows: [tx] } = await pool.query('SELECT payment_id FROM wallet_transactions WHERE id = $1', [
      res.body.data.wallet.transactions[0].id,
    ]);
    expect(tx.payment_id).toBe(p.id);
  });

  it('declined card (cardLast4 0000): 200, balance unchanged, failed transaction recorded', async () => {
    const u = await newUser();
    await pay(u.token, topUp({ amount: 100 })).expect(200);

    const res = await pay(u.token, topUp({ amount: 250, cardLast4: '0000' })).expect(200);
    expect(res.body.data.payment).toEqual({
      paymentId: expect.any(String), status: 'failed', amount: 250, method: 'card', failureReason: DECLINED,
    });
    expect(res.body.data.wallet.balance).toBe(100);
    expect(res.body.data.wallet.transactions[0]).toMatchObject({
      type: 'top_up', amount: 250, status: 'failed', method: 'card', description: 'Card payment declined',
    });
  });

  it.each(['jazzcash', 'easypaisa'])('%s is switched off: 400 fields.method, nothing charged', async (method) => {
    const u = await newUser();
    const res = await pay(u.token, topUp({ method, accountNumber: '+923001234567', cardLast4: null }));
    expectError(res, 400, 'VALIDATION_ERROR');
    expect(res.body.error.fields).toEqual({
      method: 'JazzCash and Easypaisa are not available right now. Please pay by card.',
    });
    expect(await count('SELECT count(*) AS n FROM payments WHERE user_id = $1', [u.id])).toBe(0);
    // Also for subscriptions.
    const sub = await pay(u.token, subscribe({ method, accountNumber: '+923001234567', cardLast4: null }));
    expectError(sub, 400, 'VALIDATION_ERROR');
  });

  it('card stores only the last 4 digits; an accountNumber sent with a card is dropped', async () => {
    const u = await newUser();
    await pay(u.token, topUp({ amount: 50 })).expect(200);
    const card = await pay(u.token, topUp({ amount: 10000, accountNumber: '+923001234567', gatewayToken: 'tok_abc' }))
      .expect(200);
    expect(card.body.data.wallet.balance).toBe(10050);
    const { rows: [p] } = await pool.query('SELECT account_number, card_last4 FROM payments WHERE id = $1', [
      card.body.data.payment.paymentId,
    ]);
    expect(p).toEqual({ account_number: null, card_last4: '4242' });
  });

  it('same Idempotency-Key twice: returns the first result and charges once', async () => {
    const u = await newUser();
    const key = crypto.randomUUID();
    const first = await pay(u.token, topUp(), key).expect(200);
    const second = await pay(u.token, topUp({ amount: 900 }), key).expect(200);

    expect(second.body.data.payment).toEqual(first.body.data.payment);
    expect(second.body.data.wallet.balance).toBe(500);
    expect(await count('SELECT count(*) AS n FROM payments WHERE user_id = $1', [u.id])).toBe(1);

    // A new key is a new payment.
    const third = await pay(u.token, topUp(), crypto.randomUUID()).expect(200);
    expect(third.body.data.wallet.balance).toBe(1000);
  });

  it('same Idempotency-Key in parallel (double tap): one charge', async () => {
    const u = await newUser();
    const key = crypto.randomUUID();
    let charges = 0;
    mockGateway.setMockCharge(async () => {
      charges += 1;
      await new Promise((r) => setTimeout(r, 100)); // slow gateway
      return { status: 'success', gatewayRef: 'mock_slow' };
    });
    const results = await Promise.all([pay(u.token, topUp(), key), pay(u.token, topUp(), key), pay(u.token, topUp(), key)]);

    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(new Set(results.map((r) => r.body.data.payment.paymentId)).size).toBe(1);
    expect(charges).toBe(1);
    expect((await getWallet(u.token)).body.data.wallet.balance).toBe(500);
  });

  it('the same key from another user is a separate payment', async () => {
    const a = await newUser();
    const b = await newUser();
    const key = crypto.randomUUID();
    const ra = await pay(a.token, topUp(), key).expect(200);
    const rb = await pay(b.token, topUp(), key).expect(200);
    expect(ra.body.data.payment.paymentId).not.toBe(rb.body.data.payment.paymentId);
  });

  it.each([
    ['below 50', 49],
    ['above 10,000', 10001],
    ['not a whole number', 50.5],
  ])('rejects a top-up amount %s with 400 fields.amount', async (_, amount) => {
    const u = await newUser();
    const res = await pay(u.token, topUp({ amount }));
    expectError(res, 400, 'VALIDATION_ERROR');
    expect(res.body.error.fields).toEqual({ amount: 'Top-up amount must be a whole number from 50 to 10,000' });
    expect(await count('SELECT count(*) AS n FROM payments WHERE user_id = $1', [u.id])).toBe(0);
  });

  it('requires cardLast4 (exactly 4 digits) for cards', async () => {
    const u = await newUser();
    const noCard = await pay(u.token, topUp({ cardLast4: null }));
    expectError(noCard, 400, 'VALIDATION_ERROR');
    expect(noCard.body.error.fields).toEqual({ cardLast4: 'Last 4 card digits are required' });

    const letters = await pay(u.token, topUp({ cardLast4: '42a2' }));
    expect(letters.body.error.fields).toEqual({ cardLast4: 'Enter only the last 4 digits of the card' });

    const fullNumber = await pay(u.token, topUp({ method: 'card', cardLast4: '4242424242424242' }));
    expectError(fullNumber, 400, 'VALIDATION_ERROR');
  });

  it('refuses full card data (cardNumber, cvv) instead of silently dropping it', async () => {
    const u = await newUser();
    const res = await pay(u.token, topUp({ method: 'card', cardLast4: '4242', cardNumber: '4242424242424242', cvv: '123' }));
    expectError(res, 400, 'VALIDATION_ERROR');
    expect(Object.keys(res.body.error.fields).sort()).toEqual(['cardNumber', 'cvv']);
    expect(await count('SELECT count(*) AS n FROM payments WHERE user_id = $1', [u.id])).toBe(0);
  });

  it('rejects a malformed Idempotency-Key', async () => {
    const u = await newUser();
    const res = await pay(u.token, topUp(), 'not-a-uuid');
    expectError(res, 400, 'VALIDATION_ERROR');
    expect(res.body.error.fields).toEqual({ 'Idempotency-Key': 'Idempotency-Key must be a UUID' });
  });

  it('gateway crash -> 502 GATEWAY_ERROR, nothing credited', async () => {
    const u = await newUser();
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = await pay(u.token, topUp({ cardLast4: '9999' }));
    spy.mockRestore();
    expectError(res, 502, 'GATEWAY_ERROR');
    expect((await getWallet(u.token)).body.data.wallet).toEqual({ balance: 0, currency: 'PKR', transactions: [] });
    const { rows: [p] } = await pool.query('SELECT status FROM payments WHERE user_id = $1', [u.id]);
    expect(p.status).toBe('failed');
  });
});

// ---------------------------------------------------------------- C18 subscription
describe('C18 POST /payments: subscription', () => {
  it('success: activates the plan for 30 days, wallet balance untouched, history row added', async () => {
    const u = await newUser();
    await pay(u.token, topUp({ amount: 100 })).expect(200);

    const res = await pay(u.token, subscribe()).expect(200);
    const { payment, wallet, subscription } = res.body.data;
    expect(payment).toMatchObject({ status: 'success', amount: 299, method: 'card' });
    expect(subscription).toEqual({
      status: 'active',
      planId: 'premium_monthly',
      planName: 'Cipher Premium',
      price: 299,
      startedAt: expect.stringMatching(ISO_Z),
      expiresAt: expect.stringMatching(ISO_Z),
      autoRenew: true,
    });
    const length = Date.parse(subscription.expiresAt) - Date.parse(subscription.startedAt);
    expect(Math.round(length / DAY)).toBe(30);
    expect(Math.abs(Date.parse(subscription.startedAt) - Date.now())).toBeLessThan(10_000);

    expect(wallet.balance).toBe(100); // paid by card, not from the wallet
    expect(wallet.transactions[0]).toMatchObject({
      type: 'subscription', amount: -299, status: 'success', method: 'card',
      description: 'Cipher Premium subscription via Card',
    });
    expect((await getSub(u.token)).body.data.subscription).toEqual(subscription);
  });

  it('paying again while active adds 30 days on top of the current period', async () => {
    const u = await newUser();
    const first = (await pay(u.token, subscribe()).expect(200)).body.data.subscription;
    const second = (await pay(u.token, subscribe({ cardLast4: '1881' }))
      .expect(200)).body.data.subscription;
    expect(second.startedAt).toBe(first.startedAt);
    expect(Math.round((Date.parse(second.expiresAt) - Date.parse(first.expiresAt)) / DAY)).toBe(30);
  });

  it('returns 409 AMOUNT_MISMATCH when the amount is not the plan price', async () => {
    const u = await newUser();
    const res = await pay(u.token, subscribe({ amount: 300 }));
    expectError(res, 409, 'AMOUNT_MISMATCH');
    expect(res.body.error.fields).toEqual({ amount: 'Must be 299' });
    expect(await count('SELECT count(*) AS n FROM payments WHERE user_id = $1', [u.id])).toBe(0);
  });

  it('declined: subscription stays none, failed transaction recorded', async () => {
    const u = await newUser();
    const res = await pay(u.token, subscribe({ cardLast4: '0000' })).expect(200);
    expect(res.body.data.payment).toMatchObject({ status: 'failed', failureReason: DECLINED });
    expect(res.body.data.subscription.status).toBe('none');
    expect(res.body.data.wallet.transactions[0]).toMatchObject({
      type: 'subscription', amount: -299, status: 'failed', description: 'Card payment declined',
    });
  });
});

// ---------------------------------------------------------------- C16 / C17
describe('C16 cancel and C17 renew', () => {
  async function subscribedUser() {
    const u = await newUser();
    await pay(u.token, subscribe()).expect(200);
    return u;
  }

  it('cancel: active -> cancelled, autoRenew false; cancelling again is 409 NOT_ACTIVE', async () => {
    const u = await subscribedUser();
    const res = await cancel(u.token).expect(200);
    expect(Object.keys(res.body.data)).toEqual(['subscription']);
    expect(res.body.data.subscription).toMatchObject({ status: 'cancelled', autoRenew: false, planName: 'Cipher Premium' });
    expect(res.body.data.subscription.expiresAt).toMatch(ISO_Z); // access until then
    expectError(await cancel(u.token), 409, 'NOT_ACTIVE');
  });

  it('cancel without a subscription is 409 NOT_ACTIVE', async () => {
    const u = await newUser();
    expectError(await cancel(u.token), 409, 'NOT_ACTIVE');
  });

  it('renew: cancelled and not expired -> active with autoRenew true', async () => {
    const u = await subscribedUser();
    const cancelled = (await cancel(u.token)).body.data.subscription;
    const res = await renew(u.token).expect(200);
    expect(res.body.data.subscription).toEqual({ ...cancelled, status: 'active', autoRenew: true });
  });

  it('renew after expiry -> 409 SUBSCRIPTION_EXPIRED (and GET already shows expired)', async () => {
    const u = await subscribedUser();
    await cancel(u.token).expect(200);
    await pool.query(`UPDATE subscriptions SET expires_at = now() - interval '1 hour' WHERE user_id = $1`, [u.id]);

    expect((await getSub(u.token)).body.data.subscription.status).toBe('expired');
    expectError(await renew(u.token), 409, 'SUBSCRIPTION_EXPIRED');
    expectError(await cancel(u.token), 409, 'NOT_ACTIVE');

    // Paying again starts a fresh period.
    const again = (await pay(u.token, subscribe()).expect(200)).body.data.subscription;
    expect(again.status).toBe('active');
    expect(Math.abs(Date.parse(again.startedAt) - Date.now())).toBeLessThan(10_000);
  });

  it('renew without a subscription is 409 NOT_ACTIVE', async () => {
    const u = await newUser();
    expectError(await renew(u.token), 409, 'NOT_ACTIVE');
  });
});

// ---------------------------------------------------------------- daily job
describe('subscription expiry job', () => {
  const make = async (status, autoRenew, expiresIn) => {
    const u = await newUser();
    await pool.query(
      `UPDATE subscriptions
          SET status = $2, auto_renew = $3, plan_id = 'premium_monthly', price = 299,
              started_at = now() - interval '30 days', expires_at = now() + make_interval(secs => $4)
        WHERE user_id = $1`,
      [u.id, status, autoRenew, expiresIn],
    );
    return u;
  };
  const statusOf = async (ids) => {
    const { rows } = await pool.query('SELECT user_id, status, auto_renew FROM subscriptions WHERE user_id = ANY($1)', [ids]);
    return Object.fromEntries(rows.map((r) => [r.user_id, [r.status, r.auto_renew]]));
  };

  it('mock gateway (no renewal billing): every ended period expires, also with auto-renew on', async () => {
    const activeEnded = (await make('active', false, -60)).id;
    const cancelledEnded = (await make('cancelled', false, -60)).id;
    const autoRenewEnded = (await make('active', true, -60)).id;
    const stillRunning = (await make('active', true, 3600)).id;

    const result = await runSubscriptionExpiry(pool, { log: () => {} });
    expect(result.expired).toBeGreaterThanOrEqual(3);
    expect(result.renewalsDue).toBe(0);

    expect(await statusOf([activeEnded, cancelledEnded, autoRenewEnded, stillRunning])).toEqual({
      [activeEnded]: ['expired', false],
      [cancelledEnded]: ['expired', false],
      [autoRenewEnded]: ['expired', false], // no free months while renewals cannot be charged
      [stillRunning]: ['active', true],
    });

    // Running it again changes nothing.
    expect((await runSubscriptionExpiry(pool, { log: () => {} })).expired).toBe(0);
  });

  it('a gateway that bills renewals keeps auto-renew subscriptions active (renewal due)', async () => {
    const autoRenewEnded = (await make('active', true, -60)).id;
    const noRenewEnded = (await make('active', false, -60)).id;
    const result = await runSubscriptionExpiry(pool, { log: () => {}, supportsRenewals: true });
    expect(result.renewalsDue).toBeGreaterThanOrEqual(1);
    expect(await statusOf([autoRenewEnded, noRenewEnded])).toEqual({
      [autoRenewEnded]: ['active', true],
      [noRenewEnded]: ['expired', false],
    });
  });

  it('full flow: subscribe, period ends with auto-renew on -> expired, renew 409, pay 299 again', async () => {
    const u = await newUser();
    const first = (await pay(u.token, subscribe()).expect(200)).body.data.subscription;
    expect(first).toMatchObject({ status: 'active', autoRenew: true });

    // 30 days later (before the nightly job has run): already shown as expired.
    await pool.query(`UPDATE subscriptions SET expires_at = now() - interval '1 minute' WHERE user_id = $1`, [u.id]);
    expect((await getSub(u.token)).body.data.subscription).toMatchObject({ status: 'expired', autoRenew: false });
    expectError(await renew(u.token), 409, 'SUBSCRIPTION_EXPIRED');
    expectError(await cancel(u.token), 409, 'NOT_ACTIVE');

    // Paying 299 again starts a fresh 30-day period from now.
    const again = (await pay(u.token, subscribe()).expect(200)).body.data.subscription;
    expect(again).toMatchObject({ status: 'active', autoRenew: true, price: 299 });
    expect(Math.abs(Date.parse(again.startedAt) - Date.now())).toBeLessThan(10_000);
    expect(Math.round((Date.parse(again.expiresAt) - Date.parse(again.startedAt)) / DAY)).toBe(30);
  });
});

// ---------------------------------------------------------------- webhook placeholder
describe('POST /webhooks/payments/:gateway (placeholder)', () => {
  const hook = (gateway, body, secret = config.payments.webhookSecret) =>
    request(app).post(`/webhooks/payments/${gateway}`).set('X-Webhook-Secret', secret).send(body);

  it('finishes a pending payment once; repeats are harmless', async () => {
    const u = await newUser();
    mockGateway.setMockCharge(() => ({ status: 'pending', gatewayRef: 'mock_async' }));
    const res = await pay(u.token, topUp()).expect(200);
    expect(res.body.data.payment.status).toBe('pending');
    expect(res.body.data.wallet).toEqual({ balance: 0, currency: 'PKR', transactions: [] });

    const { paymentId } = res.body.data.payment;
    expect((await hook('mock', { paymentId, status: 'success', gatewayRef: 'mock_async' }).expect(200)).body)
      .toEqual({ success: true, data: null });
    await hook('mock', { paymentId, status: 'success' }).expect(200);
    await hook('mock', { paymentId, status: 'failed' }).expect(200);

    const wallet = (await getWallet(u.token)).body.data.wallet;
    expect(wallet.balance).toBe(500);
    expect(wallet.transactions).toHaveLength(1);
  });

  it('checks the gateway name, the secret, the body and the payment id', async () => {
    expectError(await hook('jazzcash', { paymentId: crypto.randomUUID(), status: 'success' }), 404, 'NOT_FOUND');
    expectError(await hook('mock', { paymentId: crypto.randomUUID(), status: 'success' }, 'wrong-secret-1234567'), 403, 'FORBIDDEN');
    expectError(await hook('mock', { paymentId: 'x', status: 'success' }), 400, 'VALIDATION_ERROR');
    expectError(await hook('mock', { paymentId: crypto.randomUUID(), status: 'success' }), 404, 'NOT_FOUND');
  });
});
