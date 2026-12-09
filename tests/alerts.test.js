'use strict';

/**
 * Alert history: C11 list and C12 details. Triggering an SOS (B1) is out of scope, so every
 * alert here is inserted directly with SQL (insertAlert fixture), like the seeded history.
 */

const crypto = require('node:crypto');
const request = require('supertest');
const app = require('../src/app');
const { pool } = require('../src/db');
const { signAccessToken } = require('../src/services/token.service');
const { registerUser, insertAlert, ISO_Z } = require('./helpers/fixtures');

const auth = (token) => ({ Authorization: `Bearer ${token}` });
const list = (token, query = {}) => request(app).get('/api/v1/alerts').set(auth(token)).query(query);
const details = (token, id) => request(app).get(`/api/v1/alerts/${id}`).set(auth(token));

const ALERT_KEYS = [
  'id', 'createdAt', 'triggerType', 'channel', 'status', 'recipients',
  'location', 'message', 'smsCost', 'evidenceId',
];
const EVIDENCE_KEYS = [
  'id', 'type', 'source', 'title', 'createdAt', 'durationSec', 'sizeBytes',
  'encrypted', 'alertId', 'location', 'uploadStatus',
];
const minutesAgo = (n) => new Date(Date.now() - n * 60 * 1000);

const expectError = (res, status, code) => {
  expect(res.status).toBe(status);
  expect(res.body.success).toBe(false);
  expect(res.body.error.code).toBe(code);
};

/** A fresh app user; returns { token, user }. */
async function newUser() {
  const u = await registerUser(app);
  return { token: u.accessToken, user: u.user };
}

// ---------------------------------------------------------------- B1 out of scope
describe('B1 POST /api/v1/alerts/sos (out of scope)', () => {
  it('is not an endpoint any more: 404 NOT_FOUND, nothing stored', async () => {
    const u = await newUser();
    const res = await request(app).post('/api/v1/alerts/sos').set(auth(u.token)).send({ triggerType: 'manual' });
    expectError(res, 404, 'NOT_FOUND');
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM sos_alerts WHERE user_id = $1', [u.user.id]);
    expect(rows[0].n).toBe(0);
  });
});

// ---------------------------------------------------------------- C11
describe('C11 GET /api/v1/alerts', () => {
  let u;
  const ids = [];

  beforeAll(async () => {
    u = await newUser();
    const triggers = ['calculator_pin', 'power_button', 'manual'];
    for (let i = 0; i < triggers.length; i += 1) {
      const { alertId } = await insertAlert(u.user.id, { triggerType: triggers[i], createdAt: minutesAgo(30 - i) });
      ids.push(alertId);
    }
  });

  it('returns { alerts, nextCursor } newest first, only my alerts', async () => {
    const res = await list(u.token).expect(200);
    expect(res.body.success).toBe(true);
    expect(Object.keys(res.body.data)).toEqual(['alerts', 'nextCursor']);
    expect(res.body.data.alerts.map((a) => a.id)).toEqual([...ids].reverse());
    expect(res.body.data.alerts.map((a) => a.triggerType)).toEqual(['manual', 'power_button', 'calculator_pin']);
    expect(res.body.data.nextCursor).toBeNull();
    expect(Object.keys(res.body.data.alerts[0])).toEqual(ALERT_KEYS);
    expect(res.body.data.alerts[0].evidenceId).toEqual(expect.any(String));
  });

  it('maps every SosAlert field (channel, status, recipients in slot order, location, money)', async () => {
    const v = await newUser();
    const at = minutesAgo(5);
    const { alertId, evidenceId } = await insertAlert(v.user.id, {
      triggerType: 'calculator_pin',
      channel: 'sms_and_internet',
      createdAt: at,
      location: { lat: 31.5204, lng: 74.3587, address: 'Gulberg III, Lahore' },
      message: 'SOS from Sara Ahmed. I need help. My live location is attached. https://maps.google.com/?q=31.5204,74.3587',
      recipients: [
        { name: 'Hina Ahmed', phone: '+923001234567', status: 'delivered' },
        { name: 'Bilal Ahmed', phone: '+923019876543', status: 'undelivered' },
      ],
    });
    await insertAlert(v.user.id, {
      channel: 'internet',
      createdAt: minutesAgo(10),
      recipients: [
        { name: 'Hina Ahmed', phone: '+923001234567', status: 'undelivered' },
        { name: 'Bilal Ahmed', phone: '+923019876543', status: 'undelivered' },
      ],
      evidence: null,
    });

    const { alerts } = (await list(v.token).expect(200)).body.data;
    expect(alerts[0]).toEqual({
      id: alertId,
      createdAt: at.toISOString(),
      triggerType: 'calculator_pin',
      channel: 'sms_and_internet',
      status: 'delivered',
      recipients: [
        { name: 'Hina Ahmed', phone: '+923001234567', status: 'delivered' },
        { name: 'Bilal Ahmed', phone: '+923019876543', status: 'undelivered' },
      ],
      location: { lat: 31.5204, lng: 74.3587, address: 'Gulberg III, Lahore' },
      message: 'SOS from Sara Ahmed. I need help. My live location is attached. https://maps.google.com/?q=31.5204,74.3587',
      smsCost: 4,
      evidenceId,
    });
    expect(alerts[1]).toMatchObject({
      channel: 'internet', status: 'undelivered', smsCost: 0, location: null, evidenceId: null,
    });
    expect(alerts[1].createdAt).toMatch(ISO_Z);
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
    const fresh = await newUser();
    const res = await list(fresh.token).expect(200);
    expect(res.body.data).toEqual({ alerts: [], nextCursor: null });
  });

  it('rejects a bad limit or cursor with 400 VALIDATION_ERROR', async () => {
    const badLimit = await list(u.token, { limit: 0 });
    expectError(badLimit, 400, 'VALIDATION_ERROR');
    expect(badLimit.body.error.fields).toEqual({ limit: expect.any(String) });
    expectError(await list(u.token, { cursor: 'abc' }), 400, 'VALIDATION_ERROR');
    // A cursor that is someone else's alert id is not valid for me.
    const other = await newUser();
    const { alertId: otherId } = await insertAlert(other.user.id);
    const foreign = await list(u.token, { cursor: otherId });
    expectError(foreign, 400, 'VALIDATION_ERROR');
    expect(foreign.body.error.fields).toEqual({ cursor: 'Invalid cursor' });
  });

  it('rejects ngo/admin tokens with 403 FORBIDDEN and missing tokens with 401 INVALID_TOKEN', async () => {
    const ngo = signAccessToken({ id: crypto.randomUUID(), role: 'ngo' });
    expectError(await list(ngo), 403, 'FORBIDDEN');
    expectError(await request(app).get('/api/v1/alerts'), 401, 'INVALID_TOKEN');
  });
});

// ---------------------------------------------------------------- C12
describe('C12 GET /api/v1/alerts/:id', () => {
  it('returns { alert, evidence } for my alert', async () => {
    const u = await newUser();
    const location = { lat: 31.4697, lng: 74.2728, address: 'Johar Town, Lahore' };
    const { alertId, evidenceId } = await insertAlert(u.user.id, {
      location, evidence: { durationSec: 63, sizeBytes: 1008000 },
    });
    const res = await details(u.token, alertId).expect(200);
    expect(Object.keys(res.body.data)).toEqual(['alert', 'evidence']);
    expect(Object.keys(res.body.data.alert)).toEqual(ALERT_KEYS);
    expect(res.body.data.alert).toMatchObject({ id: alertId, evidenceId, location });
    // Same alert as in the C11 list.
    const listed = (await list(u.token)).body.data.alerts[0];
    expect(res.body.data.alert).toEqual(listed);

    expect(Object.keys(res.body.data.evidence)).toEqual(EVIDENCE_KEYS);
    expect(res.body.data.evidence).toEqual({
      id: evidenceId,
      type: 'audio',
      source: 'sos',
      title: 'SOS recording',
      createdAt: res.body.data.alert.createdAt,
      durationSec: 63,
      sizeBytes: 1008000,
      encrypted: true,
      alertId,
      location: 'Johar Town, Lahore',
      uploadStatus: 'uploaded',
    });
  });

  it("returns evidence: null when the alert's evidence was removed", async () => {
    const u = await newUser();
    const { alertId } = await insertAlert(u.user.id);
    await pool.query('DELETE FROM evidence WHERE alert_id = $1', [alertId]);
    const res = await details(u.token, alertId).expect(200);
    expect(res.body.data.evidence).toBeNull();
    expect(res.body.data.alert.evidenceId).toBeNull();
  });

  it("returns 404 NOT_FOUND for another user's alert, an unknown id and a malformed id", async () => {
    const owner = await newUser();
    const { alertId } = await insertAlert(owner.user.id);
    const intruder = await newUser();

    expectError(await details(intruder.token, alertId), 404, 'NOT_FOUND');
    expectError(await details(intruder.token, crypto.randomUUID()), 404, 'NOT_FOUND');
    expectError(await details(intruder.token, 'not-a-uuid'), 404, 'NOT_FOUND');
  });

  it('rejects missing tokens with 401 INVALID_TOKEN', async () => {
    expectError(await request(app).get(`/api/v1/alerts/${crypto.randomUUID()}`), 401, 'INVALID_TOKEN');
  });
});

// ---------------------------------------------------------------- webhook removed
describe('POST /webhooks/sms-status (removed with B1)', () => {
  it('no longer exists: 404 NOT_FOUND', async () => {
    const res = await request(app).post('/webhooks/sms-status').set('X-Webhook-Secret', 'x'.repeat(32))
      .send({ providerMsgId: 'x', status: 'delivered' });
    expectError(res, 404, 'NOT_FOUND');
  });
});
