'use strict';

/**
 * URL of the page linked in password reset emails. Two audiences:
 *   'app' (app users, role user)    -> APP_RESET_URL (default auto): opened on the phone.
 *   'web' (NGO / admin accounts)    -> WEB_RESET_URL (default <WEB_ORIGIN>/reset-password): the portal.
 *
 * <url>  -> that URL, as-is.
 * auto   -> development only: this backend's temporary page at
 *           http://<this PC's current LAN IPv4>:<PORT>/reset-password, worked out again for every
 *           email, so a new Wi-Fi IP is picked up without editing .env or restarting. Falls back to
 *           localhost when no LAN IP is found.
 *
 * The link is never built from the request's Host header: anyone can set that header, and
 * the reset email would then carry their link.
 */

const os = require('node:os');
const config = require('../config');

const RESET_PATH = '/reset-password';

// Virtual / VPN adapters whose IPs a phone on the Wi-Fi cannot reach.
const SKIP = /vmware|virtualbox|vbox|vethernet|hyper-v|wsl|docker|loopback|bluetooth|tailscale|zerotier|vpn|tap|tun/i;
const WIFI = /wi-?fi|wlan|wireless/i;
const WIRED = /ethernet|^eth|^en/i;

/**
 * Best LAN IPv4 of this machine: Wi-Fi first, then wired, then any other real adapter.
 * @param {ReturnType<typeof os.networkInterfaces>} [interfaces] for tests
 * @returns {string|null}
 */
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

/**
 * The reset page URL (without the token) to put in an email right now.
 * @param {{ audience?: 'app'|'web', interfaces?: object }} [options]
 */
function resetPageUrl({ audience = 'app', interfaces } = {}) {
  const setting = audience === 'web' ? config.webResetUrl : config.appResetUrl;
  if (setting !== 'auto') return setting;
  const host = lanIPv4(interfaces) || 'localhost';
  return `http://${host}:${config.port}${RESET_PATH}`;
}

/** Reset page for an account role: app users -> 'app', NGO / admin -> 'web'. */
const audienceForRole = (role) => (role === 'user' ? 'app' : 'web');

module.exports = { resetPageUrl, audienceForRole, lanIPv4 };
