'use strict';

/**
 * TEMPORARY: minimal password reset page (GET /reset-password), outside /api/v1.
 * Used as WEB_RESET_URL until the Admin/NGO web portal has its own reset page.
 * Remove this file and src/public/reset-password/ once the portal takes over.
 */

const fs = require('node:fs');
const path = require('node:path');
const { Router } = require('express');
const config = require('../config');

const PAGE_DIR = path.join(__dirname, '../public/reset-password');

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// "Go to login" target for NGO/Admin accounts.
const webLoginUrl = new URL('/login', config.webOrigin).toString();
const html = fs
  .readFileSync(path.join(PAGE_DIR, 'index.html'), 'utf8')
  .replace('{{WEB_LOGIN_URL}}', escapeHtml(webLoginUrl));

const router = Router();

router.get('/reset-password', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.type('html').send(html);
});

router.get('/reset-password/app.js', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(PAGE_DIR, 'app.js'));
});

module.exports = router;
