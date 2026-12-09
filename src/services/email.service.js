'use strict';

/**
 * sendEmail({ to, subject, text, html? }). EMAIL_MODE=smtp sends via nodemailer; console prints
 * it in the terminal. Tests keep emails in an in-memory outbox (getOutbox).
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

// Retried: connection hiccups. Not retried: login errors and rejected recipients.
const TRANSIENT_CODES = new Set(['ETIMEDOUT', 'ECONNECTION', 'ESOCKET', 'EDNS', 'ECONNRESET', 'ECONNREFUSED']);
const isTransient = (err) =>
  TRANSIENT_CODES.has(err.code) || /greeting never received|timeout|socket hang up/i.test(err.message || '');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

async function sendEmail({ to, subject, text, html }) {
  const message = { from: config.email.from, to, subject, text, html };

  if (config.email.mode === 'smtp') {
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

/** SMTP check on server start. Never throws: only logs a warning. */
async function verifyEmailTransport() {
  if (config.email.mode !== 'smtp') {
    console.log('[email] EMAIL_MODE=console: emails are printed in this terminal.');
    return true;
  }
  const { host, port, secure } = config.email.smtp;
  try {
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
