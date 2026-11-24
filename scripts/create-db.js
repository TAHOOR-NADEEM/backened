'use strict';

/**
 * Creates the PostgreSQL database named in a connection URL if it does not exist.
 * Uses the pg package only (no psql needed).
 *
 *   npm run db:create        -> database from DATABASE_URL (cipher_db)
 *   npm run db:create-test   -> database from TEST_DATABASE_URL (cipher_db_test)
 */

const { Client } = require('pg');
const { targetFromArgs, dbNameOf, runCli } = require('./lib/env');

async function createDatabaseIfMissing(connectionString) {
  if (!connectionString) throw new Error('Connection URL is empty - check your .env file.');

  const dbName = dbNameOf(connectionString);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(dbName)) {
    throw new Error(`Refusing to create database with unusual name: "${dbName}"`);
  }

  // Connect to the always-present maintenance database to run CREATE DATABASE.
  const url = new URL(connectionString);
  url.pathname = '/postgres';
  const client = new Client({ connectionString: url.toString() });
  await client.connect();
  try {
    const { rowCount } = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
    if (rowCount > 0) return { dbName, created: false };
    // Identifiers cannot be parameterised; the name is validated above.
    await client.query(`CREATE DATABASE "${dbName}" ENCODING 'UTF8'`);
    return { dbName, created: true };
  } finally {
    await client.end();
  }
}

module.exports = { createDatabaseIfMissing };

if (require.main === module) {
  runCli(async () => {
    const { url } = targetFromArgs();
    const { dbName, created } = await createDatabaseIfMissing(url);
    console.log(created ? `Created database "${dbName}".` : `Database "${dbName}" already exists.`);
  });
}
