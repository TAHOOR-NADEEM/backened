'use strict';

/**
 * Seed data (safe to run any number of times: it only creates what is missing
 * and never overwrites existing rows).
 *
 *   npm run seed      -> DATABASE_URL (cipher_db)
 *
 * Creates:
 *   - Demo app user  ayesha@cipher.pk / Cipher@123  (spec sections 4 and 9), verified,
 *     with profile, 2 emergency contacts, permissions, wallet (500) and subscription ('none').
 *   - First admin from SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD (/ SEED_ADMIN_NAME) in .env.
 */

const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const { Client } = require('pg');
const { targetFromArgs, runCli } = require('./lib/env');

const BCRYPT_COST = 12;
// Section 2 password rule: min 8, 1 upper, 1 lower, 1 digit, 1 symbol.
const PASSWORD_RULE = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}$/;

// Values from the User example (section 4) and GET /users/me example (section 6, C1).
const DEMO_USER = {
  id: '3f2a9c1e-5b7d-4e8a-9c21-7d4e5f6a8b90',
  email: 'ayesha@cipher.pk',
  password: 'Cipher@123',
  createdAt: '2026-10-18T09:12:00.000Z',
  profile: {
    fullName: 'Ayesha Khan',
    age: 24,
    gender: 'Female',
    nationality: 'Pakistani',
    province: 'Punjab',
    city: 'Lahore',
    address: 'House 12, Street 4, Gulberg III',
    cnic: '35202-1234567-8',
    faceEnrolled: true,
  },
  contacts: [
    { slot: 1, name: 'Sara Khan', phone: '+923001234567', relationship: 'Sister' },
    { slot: 2, name: 'Ali Raza', phone: '+923019876543', relationship: 'Brother' },
  ],
  permissions: { camera: true, microphone: true, helplineSharing: true },
  walletBalance: 500,
};

async function inTransaction(client, fn) {
  await client.query('BEGIN');
  try {
    const result = await fn();
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

/** Returns { id, role, created } for the account, inserting it if missing. */
async function ensureAccount(client, { id, email, password, role, createdAt }) {
  const existing = await client.query(
    'SELECT id, role FROM accounts WHERE lower(email) = lower($1)',
    [email],
  );
  if (existing.rowCount > 0) return { ...existing.rows[0], created: false };

  const passwordHash = await bcrypt.hash(password, BCRYPT_COST);
  const { rows } = await client.query(
    `INSERT INTO accounts (id, email, password_hash, role, status, is_verified, created_at, updated_at)
     VALUES (COALESCE($1::uuid, gen_random_uuid()), lower(trim($2)), $3, $4, 'active', TRUE,
             COALESCE($5::timestamptz, now()), COALESCE($5::timestamptz, now()))
     RETURNING id, role`,
    [id ?? null, email, passwordHash, role, createdAt ?? null],
  );
  return { ...rows[0], created: true };
}

async function seedDemoUser(client) {
  const u = DEMO_USER;
  return inTransaction(client, async () => {
    const account = await ensureAccount(client, { ...u, role: 'user' });
    if (account.role !== 'user') {
      throw new Error(`${u.email} exists but has role "${account.role}", expected "user".`);
    }
    const userId = account.id;
    const p = u.profile;

    await client.query(
      `INSERT INTO user_profiles
         (account_id, full_name, age, gender, nationality, province, city, address, cnic, face_enrolled)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT DO NOTHING`,
      [userId, p.fullName, p.age, p.gender, p.nationality, p.province, p.city, p.address, p.cnic, p.faceEnrolled],
    );

    for (const c of u.contacts) {
      await client.query(
        `INSERT INTO emergency_contacts (user_id, slot, name, phone, relationship)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT DO NOTHING`,
        [userId, c.slot, c.name, c.phone, c.relationship],
      );
    }

    await client.query(
      `INSERT INTO user_permissions (user_id, camera, microphone, helpline_sharing)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT DO NOTHING`,
      [userId, u.permissions.camera, u.permissions.microphone, u.permissions.helplineSharing],
    );

    await client.query(
      `INSERT INTO wallets (user_id, balance) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [userId, u.walletBalance],
    );

    await client.query(
      `INSERT INTO subscriptions (user_id, status) VALUES ($1, 'none') ON CONFLICT DO NOTHING`,
      [userId],
    );

    return account;
  });
}

async function seedAdmin(client) {
  const email = (process.env.SEED_ADMIN_EMAIL || '').trim().toLowerCase();
  const password = process.env.SEED_ADMIN_PASSWORD || '';
  const name = (process.env.SEED_ADMIN_NAME || 'Cipher Admin').trim();

  if (!email || !password) {
    throw new Error('SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD must be set in .env');
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('SEED_ADMIN_EMAIL is not a valid email address');
  }
  if (!PASSWORD_RULE.test(password)) {
    throw new Error(
      'SEED_ADMIN_PASSWORD must be at least 8 characters with an uppercase letter, a lowercase letter, a digit and a symbol',
    );
  }

  return inTransaction(client, async () => {
    const account = await ensureAccount(client, { email, password, role: 'admin' });
    if (account.role !== 'admin') {
      throw new Error(`${email} exists but has role "${account.role}", expected "admin".`);
    }
    await client.query(
      'INSERT INTO admin_profiles (account_id, name) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [account.id, name],
    );
    return { ...account, email };
  });
}

/**
 * Sample activity for the demo user so the Dashboard, Alert History, Alert Details and
 * Wallet screens have data. Triggering an SOS (B1) is out of scope, so this is the only
 * source of alert history: direct inserts, no service code:
 *   3 alerts (with recipients and SOS audio evidence rows) and 5 wallet transactions.
 * The successful transactions add up to the seeded balance of 500
 * (400 + 108 top-ups - 4 - 4 SMS).
 * Only runs when the demo user has no alerts and no transactions yet and the balance is
 * still 500; otherwise it is skipped so the wallet history stays consistent.
 *
 * Note: the evidence rows say "uploaded" but no file exists on disk (storage_key is null).
 */
async function seedDemoActivity(client, userId) {
  const days = (n, hour = 10) => {
    const d = new Date(Date.now() - n * 24 * 60 * 60 * 1000);
    d.setUTCHours(hour, 0, 0, 0);
    return d.toISOString();
  };
  const msg = (loc) =>
    `SOS from ${DEMO_USER.profile.fullName}. I need help. My live location is attached.` +
    (loc ? ` https://maps.google.com/?q=${loc.lat},${loc.lng}` : '');
  const [sara, ali] = DEMO_USER.contacts;

  const alerts = [
    {
      clientAlertId: '5eed0001-0000-4000-8000-000000000001',
      at: days(2, 15),
      triggerType: 'calculator_pin',
      channel: 'sms_and_internet',
      location: { lat: 31.5204, lng: 74.3587, address: 'Gulberg III, Lahore' },
      smsCost: 4,
      recipients: [[sara, 'delivered'], [ali, 'delivered']],
      evidence: { title: 'SOS recording', durationSec: 95, sizeBytes: 1520000 },
    },
    {
      clientAlertId: '5eed0001-0000-4000-8000-000000000002',
      at: days(6, 21),
      triggerType: 'power_button',
      channel: 'internet',
      location: null,
      smsCost: 0,
      recipients: [[sara, 'pending'], [ali, 'pending']],
      evidence: { title: 'SOS recording', durationSec: 42, sizeBytes: 672000 },
    },
    {
      clientAlertId: '5eed0001-0000-4000-8000-000000000003',
      at: days(10, 18),
      triggerType: 'manual',
      channel: 'sms_and_internet',
      location: { lat: 31.4697, lng: 74.2728, address: 'Johar Town, Lahore' },
      smsCost: 4,
      recipients: [[sara, 'delivered'], [ali, 'undelivered']],
      evidence: { title: 'SOS recording', durationSec: 63, sizeBytes: 1008000 },
    },
  ];

  return inTransaction(client, async () => {
    const { rows: [state] } = await client.query(
      `SELECT (SELECT count(*) FROM sos_alerts WHERE user_id = $1)::int AS alerts,
              (SELECT count(*) FROM wallet_transactions WHERE user_id = $1)::int AS transactions,
              (SELECT balance FROM wallets WHERE user_id = $1 FOR UPDATE) AS balance`,
      [userId],
    );
    if (state.alerts > 0 || state.transactions > 0 || Number(state.balance) !== DEMO_USER.walletBalance) {
      return { created: false };
    }

    const { rows: [perm] } = await client.query(
      'SELECT helpline_sharing FROM user_permissions WHERE user_id = $1',
      [userId],
    );

    // Card only, like the app right now (JazzCash/Easypaisa are switched off).
    await client.query(
      `INSERT INTO wallet_transactions (user_id, type, amount, status, method, description, created_at) VALUES
         ($1, 'top_up', 400, 'success', 'card', 'Wallet top-up via Card', $2),
         ($1, 'top_up', 250, 'failed', 'card', 'Card payment declined', $3),
         ($1, 'top_up', 108, 'success', 'card', 'Wallet top-up via Card', $4)`,
      [userId, days(14, 9), days(13, 11), days(11, 12)],
    );

    for (const a of alerts) {
      const anyDelivered = a.recipients.some(([, s]) => s === 'delivered');
      const anyPending = a.recipients.some(([, s]) => s === 'pending');
      const status = anyDelivered ? 'delivered' : anyPending ? 'pending' : 'undelivered';

      const { rows: [alert] } = await client.query(
        `INSERT INTO sos_alerts
           (user_id, client_alert_id, trigger_type, channel, status, message, latitude, longitude,
            location_address, sms_cost, shared_with_ngos, triggered_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12)
         RETURNING id`,
        [
          userId, a.clientAlertId, a.triggerType, a.channel, status, msg(a.location),
          a.location?.lat ?? null, a.location?.lng ?? null, a.location?.address ?? null,
          a.smsCost, Boolean(perm?.helpline_sharing), a.at,
        ],
      );

      // One by one in slot order: uuidv7 ids keep that order (see alerts.service).
      for (const [contact, recipientStatus] of a.recipients) {
        await client.query(
          `INSERT INTO alert_recipients (id, alert_id, name, phone, status, provider_msg_id, updated_at)
           VALUES (uuidv7(), $1, $2, $3, $4, $5, $6)`,
          [
            alert.id, contact.name, contact.phone, recipientStatus,
            a.channel === 'internet' ? null : `seed-${crypto.randomUUID()}`, a.at,
          ],
        );
      }

      if (a.smsCost > 0) {
        await client.query(
          `INSERT INTO wallet_transactions (user_id, type, amount, status, method, description, alert_id, created_at)
           VALUES ($1, 'sms_deduction', $2, 'success', NULL, 'SOS SMS to 2 contacts', $3, $4)`,
          [userId, -a.smsCost, alert.id, a.at],
        );
      }

      await client.query(
        `INSERT INTO evidence
           (user_id, alert_id, type, source, title, duration_sec, size_bytes, upload_status,
            location, captured_at, created_at)
         VALUES ($1, $2, 'audio', 'sos', $3, $4, $5, 'uploaded', $6, $7, $7)`,
        [userId, alert.id, a.evidence.title, a.evidence.durationSec, a.evidence.sizeBytes,
          a.location?.address ?? null, a.at],
      );
    }
    return { created: true };
  });
}

/** Run all seeds against the given database. */
async function seed(connectionString, { log = console.log } = {}) {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    const demo = await seedDemoUser(client);
    log(`Demo user ${DEMO_USER.email}: ${demo.created ? 'created' : 'already exists (left unchanged)'}`);
    const activity = await seedDemoActivity(client, demo.id);
    log(
      activity.created
        ? 'Demo activity: 3 sample alerts and 5 wallet transactions created'
        : 'Demo activity: skipped (the demo user already has alerts or wallet transactions)',
    );
    const admin = await seedAdmin(client);
    log(`Admin ${admin.email}: ${admin.created ? 'created' : 'already exists (left unchanged)'}`);
  } finally {
    await client.end();
  }
}

module.exports = { seed, seedDemoUser, seedDemoActivity, DEMO_USER };

if (require.main === module) {
  runCli(async () => {
    const { dbName, url } = targetFromArgs();
    console.log(`Seeding database "${dbName}"`);
    await seed(url);
  });
}
