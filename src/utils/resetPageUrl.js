'use strict';

/**
 * Page linked in reset emails: 'app' -> APP_RESET_URL, 'web' (NGO/admin) -> WEB_RESET_URL.
 * 'auto' (dev only) = this backend's page at the PC's current LAN IP, re-read per email.
 * Never built from the Host header: a caller could set it and get their own link emailed.
 */

const os = require('node:os');
const config = require('../config');

const RESET_PATH = '/reset-password';

// Virtual / VPN adapters whose IPs a phone on the Wi-Fi cannot reach.
const SKIP = /vmware|virtualbox|vbox|vethernet|hyper-v|wsl|docker|loopback|bluetooth|tailscale|zerotier|vpn|tap|tun/i;
const WIFI = /wi-?fi|wlan|wireless/i;
const WIRED = /ethernet|^eth|^en/i;

/** Best LAN IPv4: Wi-Fi first, then wired, then any other real adapter. */
function lanIPv4(interfaces = os.networkInterfaces()) {
  const candidates = [];
  for (const [name, addrs] of Object.entries(interfaces)) {
    if (SKIP.test(name)) continue;
    for (const a of addrs || []) {
      const v4 = a.family === 'IPv4' || a.family === 4;
      if (!v4 || a.internal || a.address.startsWith('169.254.')) continue;
      const rank = WIFI.test(name) ? 0 : WIRED.test(name) ? 1 : 2;
      candidates.push({ rank, address: a.address });
    }
  }
  candidates.sort((x, y) => x.rank - y.rank);
  return candidates[0]?.address ?? null;
}

function resetPageUrl({ audience = 'app', interfaces } = {}) {
  const setting = audience === 'web' ? config.webResetUrl : config.appResetUrl;
  if (setting !== 'auto') return setting;
  const host = lanIPv4(interfaces) || 'localhost';
  return `http://${host}:${config.port}${RESET_PATH}`;
}

const audienceForRole = (role) => (role === 'user' ? 'app' : 'web');

module.exports = { resetPageUrl, audienceForRole, lanIPv4 };
