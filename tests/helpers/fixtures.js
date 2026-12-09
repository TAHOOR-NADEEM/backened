'use strict';

const { pool } = require('../../src/db');
const { seedDemoUser, seedDemoActivity, DEMO_USER } = require('../../scripts/seed');

/**
 * Insert the demo user (ayesha@cipher.pk / Cipher@123) into the test DB.
 * With { activity: true } also the sample alerts and wallet transactions.
 */
async function seedDemo({ activity = false } = {}) {
  const client = await pool.connect();
  try {
    const account = await seedDemoUser(client);
    if (activity) await seedDemoActivity(client, account.id);
    return account;
  } finally {
    client.release();
  }
}

/**
 * A valid emailVerificationToken for this email, as POST /auth/email-otp/verify issues it.
 * Tests of the OTP endpoints themselves live in tests/emailOtp.test.js.
 */
function emailVerificationTokenFor(email) {
  const { sign } = require('../../src/services/emailVerificationToken.service');
  return sign(String(email).trim().toLowerCase());
}

/**
 * A valid NGO sign-up emailVerificationToken (W2), as POST /web/auth/ngo/signup/verify-otp
 * issues it. Tests of those endpoints live in tests/ngoSignupOtp.test.js.
 */
function ngoVerificationTokenFor(email) {
  const { sign } = require('../../src/services/emailVerificationToken.service');
  return sign(String(email).trim().toLowerCase(), 'ngo_signup');
}

let counter = 0;
/**
 * A valid A3 register body; override any field. Each call gets a unique email and a
 * matching emailVerificationToken (unless the overrides set emailVerificationToken).
 */
function registerBody(overrides = {}) {
  counter += 1;
  const body = {
    fullName: 'Sara Ahmed',
    age: 22,
    email: `sara${counter}.${Date.now()}@example.com`,
    gender: 'Female',
    password: 'Strong@123',
    nationality: 'Pakistani',
    province: 'Sindh',
    city: 'Karachi',
    address: 'Flat 5, Block 13-D, Gulshan-e-Iqbal',
    cnic: null,
    emergencyContacts: [
      { slot: 1, name: 'Hina Ahmed', phone: '+923001234567', relationship: 'Mother' },
      { slot: 2, name: 'Bilal Ahmed', phone: '+923019876543', relationship: 'Brother' },
    ],
    permissions: { camera: true, microphone: true, helplineSharing: false },
    faceEnrolled: false,
    ...overrides,
  };
  if (!('emailVerificationToken' in overrides) && typeof body.email === 'string') {
    body.emailVerificationToken = emailVerificationTokenFor(body.email);
  }
  return body;
}

/**
 * Register a fresh app user through A3. Returns { body, user, tokens, accessToken }.
 * @param {import('express').Express} app
 */
async function registerUser(app, overrides = {}) {
  const request = require('supertest');
  const body = registerBody(overrides);
  const res = await request(app).post('/api/v1/auth/register').send(body);
  if (res.status !== 201) throw new Error(`register failed: ${res.status} ${JSON.stringify(res.body)}`);
  const { user, tokens } = res.body.data;
  return { body, user, tokens, accessToken: tokens.accessToken };
}

/**
 * Insert an SOS alert (history) directly with SQL, the way scripts/seed.js does: the trigger
 * endpoint (B1) is out of scope, so tests never create alerts through the API.
 * Inserts the alert, its recipients (uuidv7 ids, slot order), an sms_deduction wallet
 * transaction when smsCost > 0, and (unless evidence: null) a linked SOS audio evidence row.
 *
 * @param {string} userId
 * @param {{ triggerType?: string, channel?: string, status?: string, createdAt?: string|Date,
 *           location?: { lat: number, lng: number, address?: string|null }|null, smsCost?: number,
 *           message?: string, recipients?: Array<{ name: string, phone: string, status: string }>,
 *           evidence?: { title?: string, durationSec?: number|null, sizeBytes?: number,
 *                        uploadStatus?: string }|null }} [opts]
 * @returns {Promise<{ alertId: string, evidenceId: string|null }>}
 */
async function insertAlert(userId, opts = {}) {
  const {
    triggerType = 'manual',
    channel = 'sms_and_internet',
    createdAt = new Date(),
    location = null,
    smsCost = channel === 'internet' ? 0 : 4,
    message = 'SOS from Sara Ahmed. I need help. My live location is attached.',
    recipients = [
      { name: 'Hina Ahmed', phone: '+923001234567', status: 'delivered' },
      { name: 'Bilal Ahmed', phone: '+923019876543', status: 'delivered' },
    ],
    evidence = {},
  } = opts;
  const status = opts.status
    ?? (recipients.some((r) => r.status === 'delivered') ? 'delivered'
      : recipients.some((r) => r.status === 'pending') ? 'pending' : 'undelivered');
  const at = new Date(createdAt).toISOString();

  const { rows: [alert] } = await pool.query(
    `INSERT INTO sos_alerts
       (user_id, trigger_type, channel, status, message, latitude, longitude, location_address,
        sms_cost, triggered_at, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)
     RETURNING id`,
    [userId, triggerType, channel, status, message, location?.lat ?? null, location?.lng ?? null,
      location?.address ?? null, smsCost, at],
  );
  for (const r of recipients) {
    await pool.query(
      'INSERT INTO alert_recipients (id, alert_id, name, phone, status) VALUES (uuidv7(), $1, $2, $3, $4)',
      [alert.id, r.name, r.phone, r.status],
    );
  }
  if (smsCost > 0) {
    await pool.query(
      `INSERT INTO wallet_transactions (user_id, type, amount, status, method, description, alert_id, created_at)
       VALUES ($1, 'sms_deduction', $2, 'success', NULL, $3, $4, $5)`,
      [userId, -smsCost, `SOS SMS to ${recipients.length} contacts`, alert.id, at],
    );
  }
  let evidenceId = null;
  if (evidence) {
    const { rows: [ev] } = await pool.query(
      `INSERT INTO evidence
         (user_id, alert_id, type, source, title, duration_sec, size_bytes, upload_status, location, captured_at)
       VALUES ($1, $2, 'audio', 'sos', $3, $4, $5, $6, $7, $8)
       RETURNING id`,
      [userId, alert.id, evidence.title ?? 'SOS recording', evidence.durationSec ?? 30,
        evidence.sizeBytes ?? 480000, evidence.uploadStatus ?? 'uploaded', location?.address ?? null, at],
    );
    evidenceId = ev.id;
  }
  return { alertId: alert.id, evidenceId };
}

const USER_KEYS = [
  'id', 'fullName', 'age', 'email', 'gender', 'nationality', 'province', 'city',
  'address', 'cnic', 'isVerified', 'faceEnrolled', 'createdAt',
];

const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

module.exports = {
  seedDemo, registerBody, registerUser, emailVerificationTokenFor, ngoVerificationTokenFor, insertAlert,
  DEMO_USER, USER_KEYS, ISO_Z,
};
