'use strict';

/**
 * Daily clean-up for the email OTP tables (email OTP handoff, Dec 2026). The endpoints
 * already ignore stale rows; this only keeps the tables small:
 *   email_otp_sends older than 1 hour, expired email_otps, used_verification_tokens older
 *   than 1 day (a verification token lives 30 minutes, so its jti is no longer needed).
 * Exported so tests can run it directly; scheduled in jobs/index.js (server only).
 */

const db = require('../db');

/**
 * @param {{ query: Function }} [executor]
 * @param {{ log?: (msg: string) => void }} [opts]
 */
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
