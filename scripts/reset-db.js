'use strict';

/**
 * DEVELOPMENT ONLY: wipe the database, re-run every migration, then seed.
 *
 *   npm run db:reset          -> DATABASE_URL (cipher_db): drop, migrate, seed
 *   npm run db:reset -- --test -> TEST_DATABASE_URL (cipher_db_test): drop, migrate (no seed)
 *
 * "Drop everything" = DROP SCHEMA public CASCADE + CREATE SCHEMA public. This removes
 * all tables, types, extensions and data, and still works while pgAdmin is connected
 * (dropping the whole database would fail then).
 */

const { Client } = require('pg');
const { targetFromArgs, runCli } = require('./lib/env');
const { createDatabaseIfMissing } = require('./create-db');
const { runMigrations } = require('./migrate');
const { seed } = require('./seed');

runCli(async () => {
  if ((process.env.NODE_ENV || '').toLowerCase() === 'production') {
    throw new Error('Refusing to run db:reset with NODE_ENV=production.');
  }

  const { dbName, url, isTest } = targetFromArgs();
  const host = new URL(url).hostname;
  if (!['localhost', '127.0.0.1', '::1'].includes(host)) {
    throw new Error(`Refusing to reset a non-local database (host "${host}").`);
  }

  console.log(`Resetting database "${dbName}" on ${host} ...`);
  await createDatabaseIfMissing(url);

  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('DROP SCHEMA IF EXISTS public CASCADE');
    await client.query('CREATE SCHEMA public');
    // Restore PostgreSQL 15+ defaults for the public schema.
    await client.query('ALTER SCHEMA public OWNER TO pg_database_owner');
    await client.query('GRANT USAGE ON SCHEMA public TO public');
  } finally {
    await client.end();
  }
  console.log('Dropped all objects.');

  await runMigrations(url);
  if (!isTest) await seed(url);
  console.log('Done.');
});
