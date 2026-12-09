'use strict';

const { Pool, types } = require('pg');
const config = require('../config');

// DATE stays 'YYYY-MM-DD'; a JS Date would shift by the server's timezone.
types.setTypeParser(1082, (value) => value);
// NUMERIC stays a string; utils/mapper converts money to Number.

const pool = new Pool({
  connectionString: config.databaseUrl,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
  // Session in UTC so timestamps built inside SQL (json_build_object etc.) are UTC too.
  options: '-c TimeZone=UTC',
});

pool.on('error', (err) => {
  // Idle client error (e.g. DB restart); the pool replaces it.
  console.error('[db] idle client error:', err);
});

function query(text, params) {
  return pool.query(text, params);
}

/** Run fn(client) in BEGIN/COMMIT, ROLLBACK on error. All its queries must use `client`. */
async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      console.error('[db] rollback failed:', rollbackErr);
    }
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { pool, query, withTransaction };
