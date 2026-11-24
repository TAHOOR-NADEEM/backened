'use strict';

/**
 * The requests the React Native app actually sends today (frontend team's integration
 * report), replayed with the same headers and bodies. Keeps the real app working when the
 * backend changes.
 */

const crypto = require('node:crypto');
const request = require('supertest');
const app = require('../src/app');
const { seedDemo, registerBody, DEMO_USER } = require('./helpers/fixtures');

const API = '/api/v1';
const BASE_HEADERS = { Accept: 'application/json', 'Content-Type': 'application/json', 'X-Client': 'cipher-android' };

/** A request exactly like the app's fetch wrapper builds it. */
function appRequest(method, path, { token, body, headers = {} } = {}) {
  let r = request(app)[method](API + path).set({ ...BASE_HEADERS, ...headers });
  if (token) r = r.set('Authorization', `Bearer ${token}`);
  return body === undefined ? r : r.send(JSON.stringify(body));
}

let token;
let refreshToken;

beforeAll(async () => {
  await seedDemo({ activity: true });
});

describe('frontend integration report: the app requests work as sent', () => {
  it('A1 login, then A7 refresh returns a NEW refresh token that the app saves', async () => {
    const login = await appRequest('post', '/auth/login', { body: { email: DEMO_USER.email, password: DEMO_USER.password } })
      .expect(200);
    token = login.body.data.tokens.accessToken;

    const refreshed = await appRequest('post', '/auth/refresh', { body: { refreshToken: login.body.data.tokens.refreshToken } })
      .expect(200);
    expect(refreshed.body.data.tokens.refreshToken).not.toBe(login.body.data.tokens.refreshToken);
    token = refreshed.body.data.tokens.accessToken;
    refreshToken = refreshed.body.data.tokens.refreshToken;
  });

  it('GET requests and body-less POSTs with Content-Type: application/json are accepted', async () => {
    // The app sets Content-Type on every request, also when there is no body.
    await appRequest('get', '/users/me', { token }).expect(200);
    await appRequest('get', '/wallet', { token }).expect(200);
    await appRequest('get', '/subscription', { token }).expect(200);
    const cancel = await appRequest('post', '/subscription/cancel', { token });
    expect(cancel.status).toBe(409); // none -> NOT_ACTIVE (no body parsing error)
    expect(cancel.body.error.code).toBe('NOT_ACTIVE');
  });

  it('never answers 304 with an empty body (no ETag, Cache-Control: no-store)', async () => {
    const first = await appRequest('get', '/users/me', { token }).expect(200);
    expect(first.headers.etag).toBeUndefined();
    expect(first.headers['cache-control']).toBe('no-store');
    // Android's HTTP cache would send this on a repeat request.
    const again = await appRequest('get', '/users/me', { token, headers: { 'If-None-Match': 'W/"anything"' } });
    expect(again.status).toBe(200);
    expect(again.body.success).toBe(true);
    const health = await request(app).get('/api/v1/health').expect(200);
    expect(health.headers.etag).toBeUndefined();
  });

  it('GET /alerts?limit=100 and GET /evidence?limit=100 (100 is the allowed maximum)', async () => {
    const alerts = await appRequest('get', '/alerts?limit=100', { token }).expect(200);
    expect(alerts.body.data.alerts).toHaveLength(3); // seeded history
    expect(alerts.body.data).toHaveProperty('nextCursor', null);
    const evidence = await appRequest('get', '/evidence?limit=100', { token }).expect(200);
    expect(Array.isArray(evidence.body.data.evidence)).toBe(true);
  });

  it('B1 from the Emergency tab: manual, new clientAlertId, ISO triggeredAt, location null', async () => {
    const body = {
      triggerType: 'manual',
      clientAlertId: crypto.randomUUID(),
      triggeredAt: new Date().toISOString(),
      location: null,
    };
    const res = await appRequest('post', '/alerts/sos', { token, body }).expect(201);
    expect(Object.keys(res.body.data)).toEqual(['alert', 'wallet', 'evidence']);
    expect(res.body.data.alert).toMatchObject({ triggerType: 'manual', location: null, channel: 'sms_and_internet' });
    // A retry with the same clientAlertId (lost response) returns the same alert.
    const retry = await appRequest('post', '/alerts/sos', { token, body }).expect(201);
    expect(retry.body.data.alert.id).toBe(res.body.data.alert.id);
  });

  it('C7 JSON form { type, source: "manual" } still works for photo and audio', async () => {
    for (const type of ['photo', 'audio']) {
      const res = await appRequest('post', '/evidence', { token, body: { type, source: 'manual' } }).expect(201);
      expect(res.body.data.evidence).toMatchObject({ type, source: 'manual', sizeBytes: 0, uploadStatus: 'uploaded' });
    }
  });

  it('C15 plans[0] is premium_monthly with a numeric price', async () => {
    const res = await appRequest('get', '/subscription/plans', { token }).expect(200);
    expect(res.body.data.plans[0]).toMatchObject({ id: 'premium_monthly', price: 299 });
  });

  it('C18 card top-up and subscription with the exact body the app sends', async () => {
    const topUp = await appRequest('post', '/payments', {
      token,
      headers: { 'Idempotency-Key': crypto.randomUUID() },
      body: { amount: 500, purpose: 'wallet_top_up', method: 'card', cardLast4: '4242', gatewayToken: null, accountNumber: null },
    }).expect(200);
    expect(topUp.body.data.payment).toMatchObject({ status: 'success', method: 'card' });

    const price = (await appRequest('get', '/subscription/plans', { token })).body.data.plans[0].price;
    const sub = await appRequest('post', '/payments', {
      token,
      headers: { 'Idempotency-Key': crypto.randomUUID() },
      body: { amount: price, purpose: 'subscription', method: 'card', cardLast4: '4242', gatewayToken: null, accountNumber: null },
    }).expect(200);
    expect(sub.body.data.subscription).toMatchObject({ status: 'active', planId: 'premium_monthly' });
  });

  it('C18 declined card -> 200 failed; Retry with a NEW key is a new attempt', async () => {
    const body = { amount: 250, purpose: 'wallet_top_up', method: 'card', cardLast4: '0000', gatewayToken: null, accountNumber: null };
    const first = await appRequest('post', '/payments', { token, headers: { 'Idempotency-Key': crypto.randomUUID() }, body }).expect(200);
    expect(first.body.data.payment).toMatchObject({ status: 'failed', failureReason: expect.any(String) });
    const retry = await appRequest('post', '/payments', { token, headers: { 'Idempotency-Key': crypto.randomUUID() }, body }).expect(200);
    expect(retry.body.data.payment.paymentId).not.toBe(first.body.data.payment.paymentId);
  });

  it('A3 register with cnic null and the field error keys the app maps', async () => {
    const ok = await appRequest('post', '/auth/register', { body: registerBody({ cnic: null }) }).expect(201);
    expect(ok.body.data.user.cnic).toBeNull();

    const bad = registerBody();
    bad.emergencyContacts[0].phone = '0300';
    bad.permissions.camera = 'yes';
    const res = await appRequest('post', '/auth/register', { body: bad }).expect(400);
    expect(Object.keys(res.body.error.fields).sort()).toEqual(['emergencyContacts.0.phone', 'permissions.camera']);
  });

  it('A4 forgot-password and A8 logout with the app bodies', async () => {
    await appRequest('post', '/auth/forgot-password', { body: { email: DEMO_USER.email, client: 'mobile' } }).expect(200);
    const out = await appRequest('post', '/auth/logout', { token, body: { refreshToken } }).expect(200);
    expect(out.body).toEqual({ success: true, data: null });
  });
});
