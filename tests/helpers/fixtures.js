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

const USER_KEYS = [
  'id', 'fullName', 'age', 'email', 'gender', 'nationality', 'province', 'city',
  'address', 'cnic', 'isVerified', 'faceEnrolled', 'createdAt',
];

const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

module.exports = { seedDemo, registerBody, registerUser, emailVerificationTokenFor, DEMO_USER, USER_KEYS, ISO_Z };
