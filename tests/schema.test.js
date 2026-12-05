'use strict';

const { pool } = require('./helpers/db');

const EXPECTED_TABLES = [
  'accounts', 'admin_profiles', 'alert_recipients', 'emergency_contacts', 'evidence',
  'ngo_profiles', 'password_reset_tokens', 'payments', 'refresh_tokens', 'sos_alerts',
  'subscription_plans', 'subscriptions', 'user_permissions', 'user_profiles',
  'wallet_transactions', 'wallets',
];
// Migration 004 (email OTP handoff).
const EMAIL_OTP_TABLES = ['email_otp_sends', 'email_otps', 'used_verification_tokens'];

describe('database schema (migration 001)', () => {
  it('has all 16 tables from spec section 8, plus the 3 email OTP tables (migration 004)', async () => {
    const { rows } = await pool.query(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'schema_migrations' ORDER BY 1",
    );
    expect(rows.map((r) => r.tablename)).toEqual([...EXPECTED_TABLES, ...EMAIL_OTP_TABLES].sort());
  });

  it('records the migration in schema_migrations', async () => {
    const { rows } = await pool.query('SELECT filename FROM schema_migrations');
    expect(rows.map((r) => r.filename)).toContain('001_initial_schema.sql');
    expect(rows.map((r) => r.filename)).toContain('004_email_otp.sql');
  });

  it('keeps the premium_monthly plan (not truncated between test files)', async () => {
    const { rows } = await pool.query("SELECT name, price FROM subscription_plans WHERE id = 'premium_monthly'");
    expect(rows).toEqual([{ name: 'Cipher Premium', price: '299.00' }]);
  });

  it('starts each test file with empty data tables', async () => {
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM accounts');
    expect(rows[0].n).toBe(0);
  });

  it('enforces case-insensitive unique email', async () => {
    await pool.query("INSERT INTO accounts (email, password_hash, role) VALUES ('a@x.pk', 'h', 'user')");
    await expect(
      pool.query("INSERT INTO accounts (email, password_hash, role) VALUES ('A@X.pk', 'h', 'user')"),
    ).rejects.toMatchObject({ code: '23505' });
  });
});
