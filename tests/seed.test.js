'use strict';

const request = require('supertest');
const app = require('../src/app');
const { pool } = require('../src/db');
const { signAccessToken } = require('../src/services/token.service');
const { seedDemoActivity } = require('../scripts/seed');
const { seedDemo, DEMO_USER } = require('./helpers/fixtures');

const auth = { Authorization: `Bearer ${signAccessToken({ id: DEMO_USER.id, role: 'user' })}` };

beforeAll(async () => {
  await seedDemo({ activity: true });
});

describe('seeded demo activity', () => {
  it('shows 3 alerts, newest first, through C11', async () => {
    const { alerts, nextCursor } = (await request(app).get('/api/v1/alerts').set(auth).expect(200)).body.data;
    expect(nextCursor).toBeNull();
    expect(alerts.map((a) => [a.triggerType, a.channel, a.status, a.smsCost])).toEqual([
      ['calculator_pin', 'sms_and_internet', 'delivered', 4],
      ['power_button', 'internet', 'pending', 0],
      ['manual', 'sms_and_internet', 'delivered', 4],
    ]);
    expect(alerts[0].location).toEqual({ lat: 31.5204, lng: 74.3587, address: 'Gulberg III, Lahore' });
    expect(alerts[0].recipients).toEqual([
      { name: 'Sara Khan', phone: '+923001234567', status: 'delivered' },
      { name: 'Ali Raza', phone: '+923019876543', status: 'delivered' },
    ]);
    expect(alerts[2].recipients.map((r) => r.status)).toEqual(['delivered', 'undelivered']);
    expect(alerts.every((a) => a.evidenceId)).toBe(true);
  });

  it('shows the linked evidence in C12', async () => {
    const { alerts } = (await request(app).get('/api/v1/alerts').set(auth)).body.data;
    const res = await request(app).get(`/api/v1/alerts/${alerts[0].id}`).set(auth).expect(200);
    expect(res.body.data.evidence).toMatchObject({
      id: alerts[0].evidenceId, type: 'audio', source: 'sos', durationSec: 95, uploadStatus: 'uploaded',
    });
  });

  it('keeps the wallet consistent: successful transactions add up to the balance of 500', async () => {
    const { rows: [w] } = await pool.query('SELECT balance FROM wallets WHERE user_id = $1', [DEMO_USER.id]);
    const { rows: [sum] } = await pool.query(
      "SELECT sum(amount) AS total, count(*)::int AS n FROM wallet_transactions WHERE user_id = $1 AND status = 'success'",
      [DEMO_USER.id],
    );
    expect(Number(w.balance)).toBe(500);
    expect(Number(sum.total)).toBe(500);
    expect(sum.n).toBe(4);
  });

  it('is skipped on a second run (no duplicates)', async () => {
    const client = await pool.connect();
    try {
      expect(await seedDemoActivity(client, DEMO_USER.id)).toEqual({ created: false });
    } finally {
      client.release();
    }
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM sos_alerts WHERE user_id = $1', [DEMO_USER.id]);
    expect(rows[0].n).toBe(3);
  });
});
