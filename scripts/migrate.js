'use strict';

/**
 * Minimal SQL migration runner (no extra libraries).
 *
 *   npm run migrate          -> DATABASE_URL (cipher_db)
 *   npm run migrate:test     -> TEST_DATABASE_URL (cipher_db_test)
 *
 * - Files: migrations/NNN_description.sql, applied in filename order.
 * - Applied files are recorded in schema_migrations (filename + SHA-256 checksum).
 * - Each pending file runs in its own transaction together with its
 *   schema_migrations insert, so a failing file leaves no trace.
 * - Editing a file that has already been applied is an error: add a new file instead.
 * - A Postgres advisory lock stops two runners from migrating at the same time.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Client } = require('pg');
const { targetFromArgs, runCli } = require('./lib/env');

const MIGRATIONS_DIR = path.resolve(__dirname, '../migrations');
const FILE_PATTERN = /^\d{3,}_[\w-]+\.sql$/;
const LOCK_KEY = 727_001; // arbitrary constant for pg_advisory_lock

function readMigrationFiles() {
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => FILE_PATTERN.test(f))
    .sort()
    .map((filename) => {
      // Normalise line endings so a git CRLF checkout does not change the checksum.
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, filename), 'utf8').replace(/\r\n/g, '\n');
      const checksum = crypto.createHash('sha256').update(sql).digest('hex');
      return { filename, sql, checksum };
    });
}

/**
 * Apply all pending migrations to the given database.
 * @param {string} connectionString
 * @param {{ log?: (msg: string) => void }} [opts]
 * @returns {Promise<string[]>} filenames applied in this run
 */
async function runMigrations(connectionString, { log = console.log } = {}) {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename   VARCHAR(255) PRIMARY KEY,
        checksum   CHAR(64) NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);

    const { rows } = await client.query('SELECT filename, checksum FROM schema_migrations');
    const applied = new Map(rows.map((r) => [r.filename, r.checksum]));
    const files = readMigrationFiles();

    for (const { filename, checksum } of files) {
      if (applied.has(filename) && applied.get(filename) !== checksum) {
        throw new Error(
          `Migration ${filename} was changed after it was applied. ` +
            'Revert the edit and put the change in a new migration file (or run npm run db:reset in development).',
        );
      }
    }

    const pending = files.filter((f) => !applied.has(f.filename));
    if (pending.length === 0) {
      log('No pending migrations.');
      return [];
    }

    for (const { filename, sql, checksum } of pending) {
      log(`Applying ${filename} ...`);
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)', [
          filename,
          checksum,
        ]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        err.message = `Migration ${filename} failed (rolled back): ${err.message}`;
        throw err;
      }
    }
    log(`Applied ${pending.length} migration(s).`);
    return pending.map((f) => f.filename);
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => {});
    await client.end();
  }
}

module.exports = { runMigrations };

if (require.main === module) {
  runCli(async () => {
    const { dbName, url } = targetFromArgs();
    console.log(`Migrating database "${dbName}"`);
    await runMigrations(url);
  });
}
