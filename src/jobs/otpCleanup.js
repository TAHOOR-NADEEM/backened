'use strict';

/** Deletes stale email OTP rows. Only keeps the tables small: the endpoints ignore stale rows. */

const db = require('../db');

async function runOtpCleanup(executor = db, { log = console.log } = {}) {
  const sends = await executor.query(`DELETE FROM email_otp_sends WHERE sent_at < now() - interval '1 hour'`);
  const otps = await executor.query('DELETE FROM email_otps WHERE expires_at < now()');
  const tokens = await executor.query(
    `DELETE FROM used_verification_tokens WHERE used_at < now() - interval '1 day'`,
  );
  const result = { sends: sends.rowCount, otps: otps.rowCount, usedTokens: tokens.rowCount };
  log(`[job:otp-cleanup] removed ${result.otps} expired code(s), ${result.sends} send log row(s), ${result.usedTokens} used token(s)`);
  return result;
}

module.exports = { runOtpCleanup };
