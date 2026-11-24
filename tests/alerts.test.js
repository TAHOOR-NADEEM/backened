'use strict';

const crypto = require('node:crypto');
const request = require('supertest');
const app = require('../src/app');
const config = require('../src/config');
const { pool } = require('../src/db');
const { signAccessToken } = require('../src/services/token.service');
const mockSms = require('../src/services/sms/providers/mock');
const { seedDemo, registerUser, DEMO_USER, ISO_Z } = require('./helpers/fixtures');

const auth = (token) => ({ Authorization: `Bearer ${token}` });
const sos = (token, body) => request(app).post('/api/v1/alerts/sos').set(auth(token)).send(body);
const list = (token, query = {}) => request(app).get('/api/v1/alerts').set(auth(token)).query(query);
const details = (token, id) => request(app).get(`/api/v1/alerts/${id}`).set(auth(token));

const LOCATION = { lat: 31.5204, lng: 74.3587, accuracyM: 25 };
const ALERT_KEYS = [
  'id', 'createdAt', 'triggerType', 'channel', 'status', 'recipients',
  'location', 'message', 'smsCost', 'evidenceId',
];
const EVIDENCE_KEYS = [
  'id', 'type', 'source', 'title', 'createdAt', 'durationSec', 'sizeBytes',
  'encrypted', 'alertId', 'location', 'uploadStatus',
];

async function setBalance(userId, balance) {
  await pool.query('UPDATE wallets SET balance = $1 WHERE user_id = $2', [balance, userId]);
}
async function balanceOf(userId) {
  const { rows } = await pool.query('SELECT balance FROM wallets WHERE user_id = $1', [userId]);
  return Number(rows[0].balance);
}
async function count(sql, params) {
  const { rows } = await pool.query(sql, params);
  return Number(rows[0].n);
}

/** A fresh app user with a wallet balance; returns { token, user, body }. */
async function userWithBalance(balance) {
  const u = await registerUser(app);
  await setBalance(u.user.id, balance);
  return { token: u.accessToken, user: u.user, body: u.body };
}

const expectError = (res, status, code) => {
  expect(res.status).toBe(status);
  expect(res.body.success).toBe(false);
  expect(res.body.error.code).toBe(code);
};

let demoToken;

beforeAll(async () => {
  await seedDemo();
  demoToken = signAccessToken({ id: DEMO_USER.id, role: 'user' });
});

beforeEach(() => {
  mockSms.clearSent();
  mockSms.setMockResult(null);
});

// ---------------------------------------------------------------- B1
describe('B1 POST /api/v1/alerts/sos', () => {
  it('with enough balance: deducts 4, records the transaction, delivers SMS to both contacts', async () => {
    const before = await balanceOf(DEMO_USER.id);
    const clientAlertId = crypto.randomUUID();
    const triggeredAt = '2026-11-17T15:24:00.000Z';

    const started = Date.now();
    const res = await sos(demoToken, { triggerType: 'calculator_pin', clientAlertId, triggeredAt, location: LOCATION })
      .expect(201);
    expect(Date.now() - started).toBeLessThan(3000);

    expect(res.body.success).toBe(true);
    expect(Object.keys(res.body.data)).toEqual(['alert', 'wallet', 'evidence']);
    const { alert, wallet, evidence } = res.body.data;

    // alert
    expect(Object.keys(alert)).toEqual(ALERT_KEYS);
    expect(alert).toEqual({
      id: expect.any(String),
      createdAt: expect.stringMatching(ISO_Z),
      triggerType: 'calculator_pin',
      channel: 'sms_and_internet',
      status: 'delivered',
      recipients: [
        { name: 'Sara Khan', phone: '+923001234567', status: 'delivered' },
        { name: 'Ali Raza', phone: '+923019876543', status: 'delivered' },
      ],
      location: { lat: 31.5204, lng: 74.3587, address: null },
      message:
        'SOS from Ayesha Khan. I need help. My live location is attached. https://maps.google.com/?q=31.5204,74.3587',
      smsCost: 4,
      evidenceId: evidence.id,
    });

    // wallet: balance dropped by 4, newest transaction is the deduction
    expect(wallet.balance).toBe(before - 4);
    expect(wallet.currency).toBe('PKR');
    expect(wallet.transactions[0]).toEqual({
      id: expect.any(String),
      type: 'sms_deduction',
      amount: -4,
      status: 'success',
      method: null,
      description: 'SOS SMS to 2 contacts',
      createdAt: expect.stringMatching(ISO_Z),
    });
    expect(await balanceOf(DEMO_USER.id)).toBe(before - 4);
    const { rows: [tx] } = await pool.query(
      'SELECT alert_id FROM wallet_transactions WHERE id = $1',
      [wallet.transactions[0].id],
    );
    expect(tx.alert_id).toBe(alert.id);

    // evidence row for the SOS audio
    expect(Object.keys(evidence)).toEqual(EVIDENCE_KEYS);
    expect(evidence).toEqual({
      id: expect.any(String),
      type: 'audio',
      source: 'sos',
      title: 'SOS recording',
      createdAt: triggeredAt,
      durationSec: null,
      sizeBytes: 0,
      encrypted: true,
      alertId: alert.id,
      location: null,
      uploadStatus: 'awaiting_upload',
    });

    // SMS went out once per contact with the alert message
    expect(mockSms.sent).toEqual([
      { phone: '+923001234567', text: alert.message },
      { phone: '+923019876543', text: alert.message },
    ]);

    // stored details
    const { rows: [row] } = await pool.query(
      'SELECT client_alert_id, triggered_at, shared_with_ngos FROM sos_alerts WHERE id = $1',
      [alert.id],
    );
    expect(row.client_alert_id).toBe(clientAlertId);
    expect(row.triggered_at.toISOString()).toBe(triggeredAt);
    expect(row.shared_with_ngos).toBe(true); // demo user has helplineSharing on
    const { rows: recipients } = await pool.query(
      'SELECT provider_msg_id FROM alert_recipients WHERE alert_id = $1',
      [alert.id],
    );
    expect(recipients.every((r) => r.provider_msg_id.startsWith('mock-'))).toBe(true);
  });

  it('with zero balance: internet channel, cost 0, still 201, no SMS, no deduction', async () => {
    const u = await userWithBalance(0);
    const res = await sos(u.token, { triggerType: 'manual' }).expect(201);
    const { alert, wallet, evidence } = res.body.data;

    expect(alert).toMatchObject({
      triggerType: 'manual',
      channel: 'internet',
      status: 'pending',
      smsCost: 0,
      location: null,
      message: 'SOS from Sara Ahmed. I need help. My live location is attached.',
      recipients: [
        { name: 'Hina Ahmed', phone: '+923001234567', status: 'pending' },
        { name: 'Bilal Ahmed', phone: '+923019876543', status: 'pending' },
      ],
    });
    expect(wallet).toEqual({ balance: 0, currency: 'PKR', transactions: [] });
    expect(evidence.alertId).toBe(alert.id);
    expect(mockSms.sent).toHaveLength(0);

    const { rows: [row] } = await pool.query(
      'SELECT shared_with_ngos, triggered_at FROM sos_alerts WHERE id = $1',
      [alert.id],
    );
    expect(row.shared_with_ngos).toBe(false); // registered with helplineSharing false
    expect(Math.abs(row.triggered_at - Date.now())).toBeLessThan(10_000); // server time
  });

  it('with a balance just below the cost (3 < 4): falls back to internet without touching the wallet', async () => {
    const u = await userWithBalance(3);
    const res = await sos(u.token, { triggerType: 'power_button' }).expect(201);
    expect(res.body.data.alert).toMatchObject({ channel: 'internet', smsCost: 0 });
    expect(await balanceOf(u.user.id)).toBe(3);
  });

  it('with exactly the cost: sends SMS and leaves 0', async () => {
    const u = await userWithBalance(4);
    const res = await sos(u.token, { triggerType: 'manual' }).expect(201);
    expect(res.body.data.alert).toMatchObject({ channel: 'sms_and_internet', smsCost: 4 });
    expect(res.body.data.wallet.balance).toBe(0);
  });

  it('same clientAlertId twice: returns the first alert, one deduction, SMS sent once', async () => {
    const u = await userWithBalance(100);
    const body = { triggerType: 'calculator_pin', clientAlertId: crypto.randomUUID(), location: LOCATION };

    const first = await sos(u.token, body).expect(201);
    const second = await sos(u.token, { ...body, triggerType: 'manual' }).expect(201);

    expect(second.body.data.alert).toEqual(first.body.data.alert);
    expect(second.body.data.evidence).toEqual(first.body.data.evidence);
    expect(second.body.data.wallet.balance).toBe(96);
    expect(await balanceOf(u.user.id)).toBe(96);
    expect(mockSms.sent).toHaveLength(2); // 2 contacts x 1 alert
    expect(await count('SELECT count(*) AS n FROM sos_alerts WHERE user_id = $1', [u.user.id])).toBe(1);
    expect(await count(
      "SELECT count(*) AS n FROM wallet_transactions WHERE user_id = $1 AND type = 'sms_deduction'",
      [u.user.id],
    )).toBe(1);
    expect(await count('SELECT count(*) AS n FROM evidence WHERE user_id = $1', [u.user.id])).toBe(1);
  });

  it('same clientAlertId sent in parallel: still one alert and one deduction', async () => {
    const u = await userWithBalance(100);
    const body = { triggerType: 'calculator_pin', clientAlertId: crypto.randomUUID() };
    const results = await Promise.all([sos(u.token, body), sos(u.token, body), sos(u.token, body)]);

    expect(results.map((r) => r.status)).toEqual([201, 201, 201]);
    const ids = new Set(results.map((r) => r.body.data.alert.id));
    expect(ids.size).toBe(1);
    expect(await balanceOf(u.user.id)).toBe(96);
    expect(mockSms.sent).toHaveLength(2);
  });

  it('the same clientAlertId from two different users creates two alerts', async () => {
    const a = await userWithBalance(10);
    const b = await userWithBalance(10);
    const clientAlertId = crypto.randomUUID();
    const ra = await sos(a.token, { triggerType: 'manual', clientAlertId }).expect(201);
    const rb = await sos(b.token, { triggerType: 'manual', clientAlertId }).expect(201);
    expect(ra.body.data.alert.id).not.toBe(rb.body.data.alert.id);
  });

  it('without clientAlertId every call is a new alert', async () => {
    const u = await userWithBalance(100);
    await sos(u.token, { triggerType: 'manual' }).expect(201);
    await sos(u.token, { triggerType: 'manual' }).expect(201);
    expect(await count('SELECT count(*) AS n FROM sos_alerts WHERE user_id = $1', [u.user.id])).toBe(2);
    expect(await balanceOf(u.user.id)).toBe(92);
  });

  it('marks recipients undelivered when the provider fails; alert stays delivered if one got it', async () => {
    const u = await userWithBalance(100);
    mockSms.setMockResult((phone) => (phone === '+923001234567' ? { status: 'undelivered' } : { status: 'delivered' }));
    const mixed = await sos(u.token, { triggerType: 'manual' }).expect(201);
    expect(mixed.body.data.alert.status).toBe('delivered');
    expect(mixed.body.data.alert.recipients.map((r) => r.status)).toEqual(['undelivered', 'delivered']);

    mockSms.setMockResult(() => {
      throw new Error('gateway down');
    });
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const failed = await sos(u.token, { triggerType: 'manual' }).expect(201);
    spy.mockRestore();
    expect(failed.body.data.alert.status).toBe('undelivered');
    expect(failed.body.data.alert.recipients.map((r) => r.status)).toEqual(['undelivered', 'undelivered']);
    // The money is still taken: the SMS was attempted.
    expect(failed.body.data.alert.smsCost).toBe(4);
    expect(await balanceOf(u.user.id)).toBe(92);
  });

  it('ignores malformed optional fields instead of losing the SOS', async () => {
    const u = await userWithBalance(0);
    const res = await sos(u.token, {
      triggerType: 'manual',
      clientAlertId: 'not-a-uuid',
      triggeredAt: 'yesterday',
      location: { lat: 'north', lng: 999 },
    }).expect(201);
    expect(res.body.data.alert.location).toBeNull();
  });

  it('stores a location address when the app sends one', async () => {
    const u = await userWithBalance(0);
    const res = await sos(u.token, {
      triggerType: 'manual',
      location: { ...LOCATION, address: 'Gulberg III, Lahore' },
    }).expect(201);
    expect(res.body.data.alert.location).toEqual({ lat: 31.5204, lng: 74.3587, address: 'Gulberg III, Lahore' });
    expect(res.body.data.evidence.location).toBe('Gulberg III, Lahore');
  });

  it('returns 400 VALIDATION_ERROR with fields.triggerType when it is missing or wrong', async () => {
    const missing = await sos(demoToken, {});
    expectError(missing, 400, 'VALIDATION_ERROR');
    expect(missing.body.error.fields).toEqual({ triggerType: 'Trigger type is required' });
    expectError(await sos(demoToken, { triggerType: 'shake' }), 400, 'VALIDATION_ERROR');
  });

  it('returns 422 NO_EMERGENCY_CONTACTS when the user has none, and changes nothing', async () => {
    const u = await userWithBalance(50);
    await pool.query('DELETE FROM emergency_contacts WHERE user_id = $1', [u.user.id]);
    expectError(await sos(u.token, { triggerType: 'manual' }), 422, 'NO_EMERGENCY_CONTACTS');
    expect(await balanceOf(u.user.id)).toBe(50);
    expect(await count('SELECT count(*) AS n FROM sos_alerts WHERE user_id = $1', [u.user.id])).toBe(0);
    expect(await count('SELECT count(*) AS n FROM evidence WHERE user_id = $1', [u.user.id])).toBe(0);
  });

  it('rejects ngo/admin tokens with 403 FORBIDDEN and missing tokens with 401', async () => {
    const ngo = signAccessToken({ id: crypto.randomUUID(), role: 'ngo' });
    expectError(await sos(ngo, { triggerType: 'manual' }), 403, 'FORBIDDEN');
    expectError(await request(app).post('/api/v1/alerts/sos').send({ triggerType: 'manual' }), 401, 'INVALID_TOKEN');
  });
});

// ---------------------------------------------------------------- C11
describe('C11 GET /api/v1/alerts', () => {
  let u;
  const ids = [];

  beforeAll(async () => {
    u = await userWithBalance(0);
    for (const triggerType of ['calculator_pin', 'power_button', 'manual']) {
      const res = await sos(u.token, { triggerType });
      ids.push(res.body.data.alert.id);
    }
  });

  it('returns { alerts, nextCursor } newest first, only my alerts', async () => {
    const res = await list(u.token).expect(200);
    expect(Object.keys(res.body.data)).toEqual(['alerts', 'nextCursor']);
    expect(res.body.data.alerts.map((a) => a.id)).toEqual([...ids].reverse());
    expect(res.body.data.alerts.map((a) => a.triggerType)).toEqual(['manual', 'power_button', 'calculator_pin']);
    expect(res.body.data.nextCursor).toBeNull();
    expect(Object.keys(res.body.data.alerts[0])).toEqual(ALERT_KEYS);
    expect(res.body.data.alerts[0].evidenceId).toEqual(expect.any(String));
  });

  it('pages with ?limit and ?cursor', async () => {
    const page1 = (await list(u.token, { limit: 2 }).expect(200)).body.data;
    expect(page1.alerts.map((a) => a.id)).toEqual([ids[2], ids[1]]);
    expect(page1.nextCursor).toBe(ids[1]);

    const page2 = (await list(u.token, { limit: 2, cursor: page1.nextCursor }).expect(200)).body.data;
    expect(page2.alerts.map((a) => a.id)).toEqual([ids[0]]);
    expect(page2.nextCursor).toBeNull();
  });

  it('returns an empty list for a user without alerts', async () => {
    const fresh = await registerUser(app);
    const res = await list(fresh.accessToken).expect(200);
    expect(res.body.data).toEqual({ alerts: [], nextCursor: null });
  });

  it('rejects a bad limit or cursor with 400 VALIDATION_ERROR', async () => {
    const badLimit = await list(u.token, { limit: 0 });
    expectError(badLimit, 400, 'VALIDATION_ERROR');
    expect(badLimit.body.error.fields).toEqual({ limit: expect.any(String) });
    expectError(await list(u.token, { cursor: 'abc' }), 400, 'VALIDATION_ERROR');
    // A cursor that is someone else's alert id is not valid for me.
    const other = await userWithBalance(0);
    const otherId = (await sos(other.token, { triggerType: 'manual' })).body.data.alert.id;
    const foreign = await list(u.token, { cursor: otherId });
    expectError(foreign, 400, 'VALIDATION_ERROR');
    expect(foreign.body.error.fields).toEqual({ cursor: 'Invalid cursor' });
  });
});

// ---------------------------------------------------------------- C12
describe('C12 GET /api/v1/alerts/:id', () => {
  it('returns { alert, evidence } for my alert', async () => {
    const u = await userWithBalance(10);
    const created = (await sos(u.token, { triggerType: 'manual', location: LOCATION }).expect(201)).body.data;
    const res = await details(u.token, created.alert.id).expect(200);
    expect(res.body.data).toEqual({ alert: created.alert, evidence: created.evidence });
  });

  it("returns evidence: null when the alert's evidence was removed", async () => {
    const u = await userWithBalance(0);
    const { alert } = (await sos(u.token, { triggerType: 'manual' })).body.data;
    await pool.query('DELETE FROM evidence WHERE alert_id = $1', [alert.id]);
    const res = await details(u.token, alert.id).expect(200);
    expect(res.body.data.evidence).toBeNull();
    expect(res.body.data.alert.evidenceId).toBeNull();
  });

  it("returns 404 NOT_FOUND for another user's alert, an unknown id and a malformed id", async () => {
    const owner = await userWithBalance(0);
    const { alert } = (await sos(owner.token, { triggerType: 'manual' })).body.data;
    const intruder = await registerUser(app);

    expectError(await details(intruder.accessToken, alert.id), 404, 'NOT_FOUND');
    expectError(await details(intruder.accessToken, crypto.randomUUID()), 404, 'NOT_FOUND');
    expectError(await details(intruder.accessToken, 'not-a-uuid'), 404, 'NOT_FOUND');
  });
});

// ---------------------------------------------------------------- webhook
describe('POST /webhooks/sms-status (placeholder)', () => {
  const hook = (secret, body) => {
    const r = request(app).post('/webhooks/sms-status').send(body);
    return secret ? r.set('X-Webhook-Secret', secret) : r;
  };

  it('updates the recipient and the alert status by provider_msg_id', async () => {
    const u = await userWithBalance(10);
    mockSms.setMockResult(() => ({ status: 'pending' })); // accepted, final report comes later
    const { alert } = (await sos(u.token, { triggerType: 'manual' }).expect(201)).body.data;
    expect(alert.status).toBe('pending');

    const { rows } = await pool.query(
      'SELECT provider_msg_id FROM alert_recipients WHERE alert_id = $1 ORDER BY id',
      [alert.id],
    );
    const res = await hook(config.sms.webhookSecret, { providerMsgId: rows[0].provider_msg_id, status: 'delivered' })
      .expect(200);
    expect(res.body).toEqual({ success: true, data: null });

    const after = (await details(u.token, alert.id)).body.data.alert;
    expect(after.status).toBe('delivered');
    expect(after.recipients.map((r) => r.status)).toEqual(['delivered', 'pending']);
  });

  it('rejects a missing or wrong secret with 403 FORBIDDEN', async () => {
    expectError(await hook(null, { providerMsgId: 'x', status: 'delivered' }), 403, 'FORBIDDEN');
    expectError(await hook('wrong-secret-value-123', { providerMsgId: 'x', status: 'delivered' }), 403, 'FORBIDDEN');
  });

  it('returns 404 for an unknown message id and 400 for a bad body', async () => {
    expectError(await hook(config.sms.webhookSecret, { providerMsgId: 'nope', status: 'delivered' }), 404, 'NOT_FOUND');
    expectError(await hook(config.sms.webhookSecret, { providerMsgId: 'x', status: 'read' }), 400, 'VALIDATION_ERROR');
  });
});
