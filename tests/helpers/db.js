'use strict';

const { pool } = require('../../src/db');

// Reference data inserted by migrations; never truncated.
const KEEP_TABLES = new Set(['schema_migrations', 'subscription_plans']);

/** Empty every data table in cipher_db_test (keeps the schema and reference data). */
async function truncateAll() {
  const { rows } = await pool.query(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public'",
  );
  const tables = rows.map((r) => r.tablename).filter((t) => !KEEP_TABLES.has(t));
  if (tables.length === 0) return;
  await pool.query(`TRUNCATE ${tables.map((t) => `"${t}"`).join(', ')} RESTART IDENTITY CASCADE`);
}

module.exports = { pool, truncateAll };
