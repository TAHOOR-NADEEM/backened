'use strict';

/**
 * DEVELOPMENT helper until the admin approval APIs exist (phase 2):
 * change an NGO account's status.
 *
 *   npm run ngo:status -- <email> approve    -> status 'active', approved_at = now
 *   npm run ngo:status -- <email> pending    -> status 'pending_approval'
 *   npm run ngo:status -- <email> suspend    -> status 'disabled' (login blocked, sessions ended)
 *   npm run ngo:status -- <email>            -> show the current status
 *
 * Add -- --test to act on cipher_db_test instead of cipher_db.
 */

const { Client } = require('pg');
const { targetFromArgs, runCli } = require('./lib/env');

const ACTIONS = { approve: 'active', pending: 'pending_approval', suspend: 'disabled' };

runCli(async () => {
  const args = process.argv.slice(2).filter((a) => a !== '--test');
  const [email, action] = args;
  if (!email || (action && !ACTIONS[action])) {
    throw new Error('Usage: npm run ngo:status -- <email> [approve|pending|suspend]');
  }
  const { url, dbName } = targetFromArgs();
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const { rows } = await client.query(
      `SELECT a.id, a.status, n.organization_name, n.approved_at
         FROM accounts a JOIN ngo_profiles n ON n.account_id = a.id
        WHERE lower(a.email) = lower($1) AND a.role = 'ngo'`,
      [email.trim()],
    );
    const ngo = rows[0];
    if (!ngo) throw new Error(`No NGO account with email ${email} in ${dbName}`);

    if (action) {
      const status = ACTIONS[action];
      await client.query('BEGIN');
      await client.query('UPDATE accounts SET status = $1, updated_at = now() WHERE id = $2', [status, ngo.id]);
      if (status === 'active') {
        await client.query('UPDATE ngo_profiles SET approved_at = COALESCE(approved_at, now()) WHERE account_id = $1', [ngo.id]);
      }
      if (status === 'disabled') {
        await client.query('UPDATE refresh_tokens SET revoked_at = now() WHERE account_id = $1 AND revoked_at IS NULL', [ngo.id]);
      }
      await client.query('COMMIT');
      console.log(`${ngo.organization_name} (${email}): ${ngo.status} -> ${status}`);
    } else {
      console.log(`${ngo.organization_name} (${email}): ${ngo.status}${ngo.approved_at ? `, approved ${ngo.approved_at.toISOString()}` : ''}`);
    }
  } finally {
    await client.end();
  }
});
