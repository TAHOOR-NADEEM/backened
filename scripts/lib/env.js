'use strict';

const path = require('node:path');
const dotenv = require('dotenv');

dotenv.config({ path: path.resolve(__dirname, '../../.env'), quiet: true });

/**
 * Which database a CLI script should act on.
 * Default: DATABASE_URL (cipher_db). With --test: TEST_DATABASE_URL (cipher_db_test).
 */
function targetFromArgs(argv = process.argv.slice(2)) {
  const useTest = argv.includes('--test');
  const varName = useTest ? 'TEST_DATABASE_URL' : 'DATABASE_URL';
  const url = process.env[varName];
  if (!url) throw new Error(`${varName} is not set in .env`);
  return { varName, url, dbName: dbNameOf(url), isTest: useTest };
}

function dbNameOf(connectionString) {
  return decodeURIComponent(new URL(connectionString).pathname.replace(/^\//, ''));
}

/** Friendly hint for common connection errors. */
function hintFor(err) {
  if (err.code === '28P01') return 'Wrong postgres password in .env.';
  if (err.code === '3D000') return 'Database does not exist. Run: npm run db:create (or db:create-test).';
  if (err.code === 'ECONNREFUSED') return 'PostgreSQL is not reachable on localhost:5432. Is the service running?';
  return null;
}

/** Standard CLI wrapper: run main(), print errors with a hint, set the exit code. */
function runCli(main) {
  main().catch((err) => {
    console.error(`\nError: ${err.message}`);
    const hint = hintFor(err);
    if (hint) console.error(`-> ${hint}`);
    process.exitCode = 1;
  });
}

module.exports = { targetFromArgs, dbNameOf, hintFor, runCli };
