'use strict';

const path = require('node:path');

// Runs once before all test files: make sure cipher_db_test exists and is migrated.
module.exports = async () => {
  process.env.NODE_ENV = 'test';
  require('dotenv').config({ path: path.resolve(__dirname, '../.env'), quiet: true });

  const { createDatabaseIfMissing } = require('../scripts/create-db');
  const { runMigrations } = require('../scripts/migrate');
  const { hintFor } = require('../scripts/lib/env');

  try {
    await createDatabaseIfMissing(process.env.TEST_DATABASE_URL);
    await runMigrations(process.env.TEST_DATABASE_URL, { log: () => {} });
  } catch (err) {
    throw new Error(`Test database setup failed: ${hintFor(err) || err.message}`);
  }
};
