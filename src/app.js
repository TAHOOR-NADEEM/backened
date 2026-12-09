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

// No ETags: Android's HTTP client caches responses and then sends If-None-Match, which
// would get a 304 with an EMPTY body; the app cannot parse that and reports
// "Cannot reach the server". API data is private (alerts, evidence, wallet) and must not
// sit in any cache anyway, so every API response is also marked no-store below.
app.set('etag', false);

// Development runs on plain http (phones open reset links at http://<LAN IP>:5000). There,
// helmet's default "upgrade-insecure-requests" makes the browser fetch the reset page's JS
// and API calls over https, which fail, so the form does nothing. Only localhost is exempt
// in browsers, which is why it worked on the PC. Production (behind HTTPS) keeps both.
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: { upgradeInsecureRequests: config.isProduction ? [] : null },
    },
    strictTransportSecurity: config.isProduction,
  }),
);

// Only the web portal needs CORS (it sends the cipher_rt cookie). The Android app
// is not a browser, so it is unaffected by CORS.
// Retry-After is exposed so the portal (another origin) can read it on 429 answers.
app.use(cors({ origin: config.webOrigin, credentials: true, exposedHeaders: ['Retry-After'] }));

if (!config.isTest) {
  // Never write reset tokens (…?token=…) into the logs.
  morgan.token('safe-url', (req) => req.originalUrl.replace(/([?&]token=)[^&]*/gi, '$1[redacted]'));
  const format = config.isProduction
    ? ':remote-addr - :remote-user [:date[clf]] ":method :safe-url HTTP/:http-version" :status :res[content-length] ":referrer" ":user-agent"'
    // Dev: also show who called (device IP + X-Client), to tell the app, the web portal
    // and a browser test apart when debugging connections.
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
app.use('/webhooks', webhookRoutes); // internal, not called by the app
app.use(resetPageRoutes); // TEMPORARY reset page at /reset-password (see the route file)

app.use(notFoundHandler);
app.use(errorHandler);

module.exports = app;
