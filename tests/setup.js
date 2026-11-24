'use strict';

// Runs in every test file (setupFilesAfterEnv): each file starts with empty data
// tables and closes its own DB pool at the end.
const { pool, truncateAll } = require('./helpers/db');

beforeAll(async () => {
  await truncateAll();
});

afterAll(async () => {
  await pool.end();
});
