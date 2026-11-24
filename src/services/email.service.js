'use strict';

/**
 * One entry point for outgoing email: sendEmail({ to, subject, text, html? }).
 *
 * EMAIL_MODE=smtp:    sends through nodemailer with SMTP_HOST / SMTP_PORT / SMTP_SECURE /
 *                     SMTP_USER / SMTP_PASS, from EMAIL_FROM. `text` is the plain-text
 *                     fallback shown by clients that do not render `html`.
 * EMAIL_MODE=console: prints the email (text part) in the server terminal (dev).
 *
 * NODE_ENV=test always uses console mode (see config) and keeps emails in an in-memory
 * outbox (getOutbox / clearOutbox) instead of printing them.
 */

const config = require('../config');

const outbox = [];
let transporter = null;

function getTransporter() {
  if (!transporter) {
    // Required lazily so console mode never loads nodemailer.
    const nodemailer = require('nodemailer');
    const { host, port, secure, user, pass } = config.email.smtp;
    transporter = nodemailer.createTransport({
      host,
      port,
      secure, // true for port 465 (TLS from the start); false for 587 (STARTTLS)
      auth: user ? { user, pass } : undefined,
      // Generous enough for slow or briefly congested connections, but never hangs forever.
      connectionTimeout: 15_000,
      greetingTimeout: 20_000,
      socketTimeout: 30_000,
    });
  }
  return transporter;
}

function printToConsole(message) {
  const line = '-'.repeat(72);
  console.log(
    ['', line, `[email] To:      ${message.to}`, `[email] Subject: ${message.subject}`, line, message.text, line, ''].join('\n'),
  );
}

// Connection problems worth another try (network hiccup, slow greeting). Login errors
// (EAUTH) or rejected recipients are not retried: they will not fix themselves.
const TRANSIENT_CODES = new Set(['ETIMEDOUT', 'ECONNECTION', 'ESOCKET', 'EDNS', 'ECONNRESET', 'ECONNREFUSED']);
const isTransient = (err) =>
  TRANSIENT_CODES.has(err.code) || /greeting never received|timeout|socket hang up/i.test(err.message || '');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Run fn, retrying transient connection errors after each delay in `delays`. */
async function withRetry(fn, delays) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= delays.length || !isTransient(err)) throw err;
      await sleep(delays[attempt]);
    }
  }
}

/**
 * @param {{ to: string, subject: string, text: string, html?: string }} message
 */
async function sendEmail({ to, subject, text, html }) {
  const message = { from: config.email.from, to, subject, text, html };

  if (config.email.mode === 'smtp') {
    // Every send opens its own connection, so a failed startup check does not block it.
    const info = await withRetry(() => getTransporter().sendMail(message), [2_000, 5_000]);
    return { messageId: info.messageId };
  }

  if (config.isTest) {
    outbox.push(message);
    return { messageId: null };
  }
  printToConsole(message);
  return { messageId: null };
}

/**
 * Check the SMTP connection and login (called once on server start).
 * Never throws: logs a clear warning instead, so the API still starts.
 * @returns {Promise<boolean>} true when SMTP is usable or not in use
 */
async function verifyEmailTransport() {
  if (config.email.mode !== 'smtp') {
    console.log('[email] EMAIL_MODE=console: emails are printed in this terminal.');
    return true;
  }
  const { host, port, secure } = config.email.smtp;
  try {
    // A slow network at startup should not produce a false alarm: try 3 times.
    await withRetry(() => getTransporter().verify(), [5_000, 15_000]);
    console.log(`[email] SMTP ready: ${host}:${port} (secure=${secure}).`);
    return true;
  } catch (err) {
    const lines = [
      `[email] WARNING: cannot use SMTP server ${host}:${port} (secure=${secure}): ${err.message}`,
      isTransient(err)
        ? '[email] The server keeps running. Each email tries to connect again when it is sent, but it may fail while the network problem lasts.'
        : '[email] The server keeps running, but emails (password reset links) will NOT be delivered until this is fixed.',
      `[email] ${smtpHint(err, port, secure)}`,
    ];
    console.warn(lines.join('\n'));
    return false;
  }
}

function smtpHint(err, port, secure) {
  if (err.code === 'EAUTH') {
    return 'Login rejected: check SMTP_USER / SMTP_PASS. Gmail needs an App Password, not your normal password.';
  }
  if (err.code === 'ESOCKET' && /wrong version number|ssl/i.test(err.message)) {
    return port === 465
      ? 'TLS mismatch: port 465 needs SMTP_SECURE=true.'
      : 'TLS mismatch: port 587 normally needs SMTP_SECURE=false.';
  }
  if (/greeting never received/i.test(err.message || '')) {
    return 'The mail server did not answer in time: usually a slow or unstable internet connection, a VPN, or antivirus/firewall "email protection". It often fixes itself; restart the server to check again.';
  }
  if (['ETIMEDOUT', 'ECONNECTION', 'ECONNREFUSED', 'EDNS'].includes(err.code) || err.code === 'ENOTFOUND') {
    return 'Cannot reach the server: check SMTP_HOST / SMTP_PORT and your network or firewall.';
  }
  if (secure && port === 587) return 'Port 587 normally needs SMTP_SECURE=false.';
  return 'Check the SMTP_* values in .env.';
}

/** Tests only. */
const getOutbox = () => outbox;
const clearOutbox = () => {
  outbox.length = 0;
};

module.exports = { sendEmail, verifyEmailTransport, getOutbox, clearOutbox };
