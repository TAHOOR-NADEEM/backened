'use strict';

// Started from server.js only, so tests never run them.

const cron = require('node-cron');
const { runSubscriptionExpiry } = require('./subscriptionExpiry');
const { runOtpCleanup } = require('./otpCleanup');

const TIMEZONE = 'Asia/Karachi';

async function safeRun(name, fn) {
  try {
    await fn();
  } catch (err) {
    console.error(`[job:${name}] failed: ${err.message}`);
  }
}

function startJobs() {
  // 00:15 Pakistan time
  const task = cron.schedule('15 0 * * *', () => safeRun('subscription-expiry', runSubscriptionExpiry), {
    name: 'subscription-expiry',
    timezone: TIMEZONE,
    noOverlap: true,
  });
  // 00:30 Pakistan time
  const otpTask = cron.schedule('30 0 * * *', () => safeRun('otp-cleanup', runOtpCleanup), {
    name: 'otp-cleanup',
    timezone: TIMEZONE,
    noOverlap: true,
  });
  // Catch up once at startup (the server may have been off at midnight).
  safeRun('subscription-expiry', runSubscriptionExpiry);
  safeRun('otp-cleanup', runOtpCleanup);
  return [task, otpTask];
}

module.exports = { startJobs };
