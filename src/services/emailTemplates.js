'use strict';

/**
 * Email bodies. Every template returns { subject, text, html }:
 * `html` for normal mail clients, `text` as the plain-text fallback.
 * Keep the HTML simple (inline styles, tables) so it renders in Gmail/Outlook.
 */

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/**
 * Password reset (A4).
 * @param {{ link: string, forAppUser: boolean, ttlMinutes: number }} opts
 */
function passwordResetEmail({ link, forAppUser, ttlMinutes }) {
  const subject = 'Reset your Cipher password';
  const afterReset = forAppUser
    ? 'After changing it, open the Cipher app and log in with your new password.'
    : 'After changing it, you can log in to the Cipher portal with your new password.';

  const text = [
    'Hello,',
    '',
    'We received a request to reset the password for your Cipher account.',
    `Open this link to choose a new password (it works once and expires in ${ttlMinutes} minutes):`,
    '',
    link,
    '',
    afterReset,
    '',
    'If you did not ask for this, you can ignore this email. Your password will not change.',
    '',
    '- Cipher',
  ].join('\n');

  const safeLink = escapeHtml(link);
  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${subject}</title></head>
<body style="margin:0;padding:0;background:#f4f2f8;font-family:Arial,Helvetica,sans-serif;color:#1d1b22;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f2f8;padding:24px 12px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:12px;padding:28px 24px;">
        <tr><td>
          <h1 style="margin:0 0 16px;font-size:22px;">Reset your password</h1>
          <p style="margin:0 0 16px;font-size:15px;line-height:1.5;">We received a request to reset the password for your Cipher account.</p>
          <p style="margin:0 0 24px;font-size:15px;line-height:1.5;">This link works once and expires in ${ttlMinutes} minutes.</p>
          <table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="border-radius:8px;background:#6b3fd4;">
            <a href="${safeLink}" style="display:inline-block;padding:12px 22px;font-size:15px;font-weight:bold;color:#ffffff;text-decoration:none;border-radius:8px;">Choose a new password</a>
          </td></tr></table>
          <p style="margin:24px 0 8px;font-size:13px;color:#5f5a6b;">If the button does not work, copy this link into your browser:</p>
          <p style="margin:0 0 24px;font-size:13px;word-break:break-all;"><a href="${safeLink}" style="color:#6b3fd4;">${safeLink}</a></p>
          <p style="margin:0 0 16px;font-size:15px;line-height:1.5;">${escapeHtml(afterReset)}</p>
          <p style="margin:0;font-size:13px;color:#5f5a6b;line-height:1.5;">If you did not ask for this, you can ignore this email. Your password will not change.</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

  return { subject, text, html };
}

/**
 * Sign-up verification code (POST /auth/email-otp/send). No name or personal details.
 * @param {{ code: string, ttlMinutes: number }} opts
 */
function signupOtpEmail({ code, ttlMinutes }) {
  const subject = 'Your Cipher verification code';
  const ignore = "If you didn't try to sign up for Cipher, you can ignore this email.";
  const text = [
    `Your Cipher verification code is ${code}. It expires in ${ttlMinutes} minutes.`,
    '',
    ignore,
  ].join('\n');

  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${subject}</title></head>
<body style="margin:0;padding:0;background:#f4f2f8;font-family:Arial,Helvetica,sans-serif;color:#1d1b22;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f2f8;padding:24px 12px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:12px;padding:28px 24px;">
        <tr><td>
          <p style="margin:0 0 12px;font-size:15px;line-height:1.5;">Your Cipher verification code is</p>
          <p style="margin:0 0 16px;font-size:28px;font-weight:bold;letter-spacing:6px;">${escapeHtml(code)}</p>
          <p style="margin:0 0 16px;font-size:15px;line-height:1.5;">It expires in ${escapeHtml(ttlMinutes)} minutes.</p>
          <p style="margin:0;font-size:13px;color:#777777;line-height:1.5;">${escapeHtml(ignore)}</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

  return { subject, text, html };
}

module.exports = { passwordResetEmail, signupOtpEmail, escapeHtml };
