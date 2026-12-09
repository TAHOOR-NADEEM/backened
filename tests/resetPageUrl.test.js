'use strict';

/**
 * WEB_RESET_URL=auto: reset links follow this PC's current LAN IP (development only).
 * config is frozen at load, so each case loads fresh modules with its own environment.
 */

const { lanIPv4 } = require('../src/utils/resetPageUrl');

const v4 = (address, internal = false) => ({ family: 'IPv4', address, internal });

// Shaped like os.networkInterfaces() on a Windows dev PC with VMware installed.
const WINDOWS_PC = {
  'VMware Network Adapter VMnet8': [v4('192.168.37.1')],
  'VMware Network Adapter VMnet1': [v4('192.168.152.1')],
  'Local Area Connection': [v4('10.3.0.1')],
  'Wi-Fi': [{ family: 'IPv6', address: 'fe80::1', internal: false }, v4('10.100.4.133')],
  'Loopback Pseudo-Interface 1': [v4('127.0.0.1', true)],
};

/**
 * Load resetPageUrl with these env values (undefined = not set). The .env file is ignored, so
 * the developer's own settings cannot change the results; process.env is restored afterwards.
 */
function loadWithEnv(env) {
  const saved = { ...process.env };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    let mod;
    jest.isolateModules(() => {
      jest.doMock('dotenv', () => ({ config: () => ({}) }));
      mod = require('../src/utils/resetPageUrl');
    });
    return mod;
  } finally {
    process.env = saved;
  }
}

describe('lanIPv4', () => {
  it('picks the Wi-Fi IPv4 and skips VMware, loopback and IPv6', () => {
    expect(lanIPv4(WINDOWS_PC)).toBe('10.100.4.133');
  });

  it('falls back to a wired adapter, then to any other real adapter', () => {
    expect(lanIPv4({ 'VMware Network Adapter VMnet8': [v4('192.168.37.1')], Ethernet: [v4('192.168.1.20')] }))
      .toBe('192.168.1.20');
    expect(lanIPv4({ 'Local Area Connection': [v4('10.3.0.1')] })).toBe('10.3.0.1');
  });

  it('ignores link-local addresses and returns null when nothing usable is left', () => {
    expect(lanIPv4({ 'Wi-Fi': [v4('169.254.10.2')], 'vEthernet (WSL)': [v4('172.20.0.1')] })).toBeNull();
  });
});

describe('resetPageUrl', () => {
  const BASE = { APP_RESET_URL: undefined, WEB_RESET_URL: undefined, WEB_ORIGIN: 'http://localhost:5173', PORT: '5000' };

  it('defaults: app users -> this backend at the current LAN IP, NGO/admin -> the portal', () => {
    const { resetPageUrl, audienceForRole } = loadWithEnv(BASE);
    expect(resetPageUrl({ audience: 'app', interfaces: WINDOWS_PC })).toBe('http://10.100.4.133:5000/reset-password');
    expect(resetPageUrl({ audience: 'web', interfaces: WINDOWS_PC })).toBe('http://localhost:5173/reset-password');
    expect(['user', 'ngo', 'admin'].map(audienceForRole)).toEqual(['app', 'web', 'web']);
  });

  it('auto is re-read for every email (the Wi-Fi IP may change while the server runs)', () => {
    const { resetPageUrl } = loadWithEnv({ ...BASE, APP_RESET_URL: 'auto' });
    const moved = { ...WINDOWS_PC, 'Wi-Fi': [v4('10.54.8.225')] };
    expect(resetPageUrl({ audience: 'app', interfaces: moved })).toBe('http://10.54.8.225:5000/reset-password');
  });

  it('auto without any LAN IP: localhost', () => {
    const { resetPageUrl } = loadWithEnv(BASE);
    expect(resetPageUrl({ audience: 'app', interfaces: {} })).toBe('http://localhost:5000/reset-password');
  });

  it('explicit URLs are used as-is, and WEB_RESET_URL=auto sends NGO/admin to this backend', () => {
    const explicit = loadWithEnv({
      ...BASE,
      APP_RESET_URL: 'https://api.cipher.pk/reset-password',
      WEB_RESET_URL: 'https://portal.cipher.pk/reset-password',
    });
    expect(explicit.resetPageUrl({ audience: 'app', interfaces: WINDOWS_PC })).toBe('https://api.cipher.pk/reset-password');
    expect(explicit.resetPageUrl({ audience: 'web', interfaces: WINDOWS_PC })).toBe('https://portal.cipher.pk/reset-password');

    const autoWeb = loadWithEnv({ ...BASE, WEB_RESET_URL: 'auto' });
    expect(autoWeb.resetPageUrl({ audience: 'web', interfaces: WINDOWS_PC })).toBe('http://10.100.4.133:5000/reset-password');
  });

  it('config refuses auto in production, for either link (APP_RESET_URL defaults to auto)', () => {
    const prod = { ...BASE, NODE_ENV: 'production' };
    expect(() => loadWithEnv({ ...prod, WEB_RESET_URL: 'https://portal.cipher.pk/reset-password' }))
      .toThrow(/APP_RESET_URL: must be the real https URL in production, not auto/);
    expect(() => loadWithEnv({ ...prod, APP_RESET_URL: 'https://api.cipher.pk/reset-password', WEB_RESET_URL: 'auto' }))
      .toThrow(/WEB_RESET_URL: must be the real https URL in production, not auto/);
    expect(() => loadWithEnv({ ...prod, APP_RESET_URL: 'https://api.cipher.pk/reset-password' })).not.toThrow();
  });
});
