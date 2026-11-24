'use strict';

const config = require('../src/config');
const { sendEmail, verifyEmailTransport, getOutbox, clearOutbox } = require('../src/services/email.service');
const { passwordResetEmail } = require('../src/services/emailTemplates');

describe('email service', () => {
  it('always uses console mode in tests, whatever .env says', () => {
    expect(config.email.mode).toBe('console');
  });

  it('keeps sent emails in the outbox with from, text and html', async () => {
    clearOutbox();
    await sendEmail({ to: 'a@b.pk', subject: 'Hi', text: 'plain', html: '<p>rich</p>' });
    expect(getOutbox()).toEqual([
      { from: config.email.from, to: 'a@b.pk', subject: 'Hi', text: 'plain', html: '<p>rich</p>' },
    ]);
  });

  it('verifyEmailTransport resolves true in console mode', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    await expect(verifyEmailTransport()).resolves.toBe(true);
    log.mockRestore();
  });
});

describe('passwordResetEmail template', () => {
  const link = 'http://localhost:5000/reset-password?token=abc&x=1';

  it('has an HTML part with the link and a plain-text fallback', () => {
    const mail = passwordResetEmail({ link, forAppUser: true, ttlMinutes: 30 });
    expect(mail.subject).toBe('Reset your Cipher password');
    expect(mail.text).toContain(link);
    expect(mail.text).toMatch(/30 minutes/);
    expect(mail.text).toMatch(/Cipher app/);
    expect(mail.html).toContain('href="http://localhost:5000/reset-password?token=abc&amp;x=1"');
    expect(mail.html).toMatch(/Choose a new password/);
  });

  it('words it for portal users and escapes HTML', () => {
    const mail = passwordResetEmail({ link: 'http://x/"><script>', forAppUser: false, ttlMinutes: 30 });
    expect(mail.text).toMatch(/Cipher portal/);
    expect(mail.html).not.toContain('<script>');
    expect(mail.html).toContain('&quot;&gt;&lt;script&gt;');
  });
});
