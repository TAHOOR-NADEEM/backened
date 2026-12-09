'use strict';

const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const morgan = require('morgan');

const config = require('./config');
const routes = require('./routes');
const resetPageRoutes = require('./routes/resetPage.routes');
const webhookRoutes = require('./routes/webhooks.routes');
const { errorHandler, notFoundHandler } = require('./middleware/errorHandler');

const app = express();

// No ETags: Android would get a 304 with an empty body and fail to parse it.
// API data is private, so responses are also marked no-store below.
app.set('etag', false);

// Dev runs on plain http at the LAN IP: upgrade-insecure-requests and HSTS would break the
// reset page on phones. Production (HTTPS) keeps both.
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: { upgradeInsecureRequests: config.isProduction ? [] : null },
    },
    strictTransportSecurity: config.isProduction,
  }),
);

// CORS is for the web portal only. Retry-After is exposed for its 429 handling.
app.use(cors({ origin: config.webOrigin, credentials: true, exposedHeaders: ['Retry-After'] }));

if (!config.isTest) {
  // Never write reset tokens (…?token=…) into the logs.
  morgan.token('safe-url', (req) => req.originalUrl.replace(/([?&]token=)[^&]*/gi, '$1[redacted]'));
  const format = config.isProduction
    ? ':remote-addr - :remote-user [:date[clf]] ":method :safe-url HTTP/:http-version" :status :res[content-length] ":referrer" ":user-agent"'
    // Dev: log caller IP + X-Client to tell the app, portal and browser apart.
    : ':method :safe-url :status :response-time ms - :res[content-length]  from :remote-addr :client';
  morgan.token('client', (req) => req.get('x-client') || 'browser/other');
  app.use(morgan(format));
}

app.use(express.json({ limit: '100kb' }));
app.use(cookieParser());

app.use(config.apiPrefix, (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
app.use(config.apiPrefix, routes);
app.use('/webhooks', webhookRoutes);
app.use(resetPageRoutes); // GET /reset-password (app users' reset page)

app.use(notFoundHandler);
app.use(errorHandler);

module.exports = app;
