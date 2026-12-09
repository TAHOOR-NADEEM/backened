'use strict';

const config = require('./config');
const app = require('./app');
const { pool } = require('./db');
const { verifyEmailTransport } = require('./services/email.service');
const { startJobs } = require('./jobs');
const { resetPageUrl } = require('./utils/resetPageUrl');

// 0.0.0.0 so the Android emulator (10.0.2.2) and phones on the same Wi-Fi can connect.
// Express 5 calls the listen callback with an error too (e.g. port in use).
const server = app.listen(config.port, config.host, (err) => {
  if (err) {
    console.error(`Failed to start server: ${err.message}`);
    if (err.code === 'EADDRINUSE') {
      console.error(`-> Port ${config.port} is already in use. Is another "npm run dev" still running?`);
    }
    process.exit(1);
  }
  console.log(`Cipher API listening on http://${config.host}:${config.port}${config.apiPrefix}`);
  console.log(`Health check: http://localhost:${config.port}${config.apiPrefix}/health`);
  const auto = (v) => (v === 'auto' ? ' (auto: follows the current IP of this PC)' : '');
  console.log(`Reset links, app users: ${resetPageUrl({ audience: 'app' })}${auto(config.appResetUrl)}`);
  console.log(`Reset links, NGO/admin: ${resetPageUrl({ audience: 'web' })}${auto(config.webResetUrl)}`);
  // Check SMTP in the background; a failure only logs a warning.
  verifyEmailTransport();
  jobs = startJobs();
});

let jobs = [];

function shutdown(signal) {
  console.log(`${signal} received, shutting down...`);
  for (const task of jobs) task.stop();
  server.close(async () => {
    await pool.end().catch(() => {});
    process.exit(0);
  });
  // Force exit if connections hang.
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
