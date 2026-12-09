'use strict';

/**
 * Send a sample password-reset email to check the SMTP settings in .env.
 *
 *   npm run email:test -- you@example.com
 *
 * The link inside is a dummy (it opens the reset page, which will say the link is invalid).
 */

const config = require('../src/config');
const { sendEmail, verifyEmailTransport } = require('../src/services/email.service');
const { passwordResetEmail } = require('../src/services/emailTemplates');
const { resetPageUrl } = require('../src/utils/resetPageUrl');

async function main() {
  const to = (process.argv[2] || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    console.error('Usage: npm run email:test -- you@example.com');
    process.exitCode = 1;
    return;
  }

  console.log(`EMAIL_MODE=${config.email.mode}, from: ${config.email.from}`);
  if (!(await verifyEmailTransport())) {
    process.exitCode = 1;
    return;
  }

  const link = new URL(resetPageUrl({ audience: 'app' })); // the sample is the app user email
  link.searchParams.set('token', 'test-email-dummy-token');
  const email = passwordResetEmail({ link: link.toString(), forAppUser: true, ttlMinutes: 30 });

  const { messageId } = await sendEmail({ to, ...email, subject: `[TEST] ${email.subject}` });
  console.log(
    config.email.mode === 'smtp'
      ? `Sent to ${to} (message id ${messageId}). Check the inbox and the spam folder.`
      : 'Console mode: the email was printed above, nothing was sent. Set EMAIL_MODE=smtp to send for real.',
  );
}

main().catch((err) => {
  console.error(`Sending failed: ${err.message}`);
  process.exitCode = 1;
});
