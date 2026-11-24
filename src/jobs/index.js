'use strict';

/**
 * Scheduled jobs. Started from server.js only, so tests (which import app.js) never run them.
 */

const cron = require('node-cron');
const { runSubscriptionExpiry } = require('./subscriptionExpiry');

const TIMEZONE = 'Asia/Karachi';

async function safeRun(name, fn) {
  try {
    await fn();
  } catch (err) {
    console.error(`[job:${name}] failed: ${err.message}`);
  }
}

function startJobs() {
  // Every day at 00:15 Pakistan time.
  const task = cron.schedule('15 0 * * *', () => safeRun('subscription-expiry', runSubscriptionExpiry), {
    name: 'subscription-expiry',
    timezone: TIMEZONE,
    noOverlap: true,
  });
  // Catch up once at startup (e.g. the server was off at midnight).
  safeRun('subscription-expiry', runSubscriptionExpiry);
  return [task];
}

module.exports = { startJobs };
