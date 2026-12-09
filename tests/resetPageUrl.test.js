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

/** Load resetPageUrl with these env values; restores process.env afterwards. */
function loadWithEnv(env) {
  const saved = { ...process.env };
  Object.assign(process.env, env);
  try {
    let mod;
    jest.isolateModules(() => {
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
  it('auto: http://<current LAN IP>:<PORT>/reset-password, re-read for every email', () => {
    const { resetPageUrl } = loadWithEnv({ WEB_RESET_URL: 'auto', PORT: '5000' });
    expect(resetPageUrl({ interfaces: WINDOWS_PC })).toBe('http://10.100.4.133:5000/reset-password');
    // The Wi-Fi gave the PC a new IP while the server was running.
    const moved = { ...WINDOWS_PC, 'Wi-Fi': [v4('10.100.29.49')] };
    expect(resetPageUrl({ interfaces: moved })).toBe('http://10.100.29.49:5000/reset-password');
  });

  it('auto without any LAN IP: localhost', () => {
    const { resetPageUrl } = loadWithEnv({ WEB_RESET_URL: 'auto', PORT: '5000' });
    expect(resetPageUrl({ interfaces: {} })).toBe('http://localhost:5000/reset-password');
  });

  it('an explicit URL is used as-is', () => {
    const { resetPageUrl } = loadWithEnv({ WEB_RESET_URL: 'https://portal.cipher.pk/reset-password' });
    expect(resetPageUrl({ interfaces: WINDOWS_PC })).toBe('https://portal.cipher.pk/reset-password');
  });

  it('config refuses auto in production', () => {
    expect(() => loadWithEnv({ WEB_RESET_URL: 'auto', NODE_ENV: 'production' }))
      .toThrow(/WEB_RESET_URL: must be the real https URL in production, not auto/);
  });
});
