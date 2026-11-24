'use strict';

const { Pool, types } = require('pg');
const config = require('../config');

// DATE (oid 1082): keep as 'YYYY-MM-DD' instead of a local-midnight JS Date,
// which would shift by the server's timezone when serialised.
types.setTypeParser(1082, (value) => value);
// NUMERIC (oid 1700) is left as a string on purpose; utils/mapper converts money
// fields to Number at the API boundary (spec section 8).

const pool = new Pool({
  connectionString: config.databaseUrl,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
  // Session in UTC so timestamps built inside SQL (json_build_object etc.) are UTC too.
  options: '-c TimeZone=UTC',
});

pool.on('error', (err) => {
  // An idle client errored (e.g. the DB restarted). The pool replaces it.
  console.error('[db] idle client error:', err);
});

/**
 * Run a single query on the pool.
 * @param {string} text
 * @param {unknown[]} [params]
 */
function query(text, params) {
  return pool.query(text, params);
}

/**
 * Run fn(client) inside BEGIN/COMMIT; ROLLBACK and rethrow on any error.
 * Every query that belongs to the transaction must use the given client.
 * Required by the spec for A3 (register), B1 (SOS) and C18 (payments).
 * @template T
 * @param {(client: import('pg').PoolClient) => Promise<T>} fn
 * @returns {Promise<T>}
 */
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
