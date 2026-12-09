'use strict';

const os = require('node:os');
const path = require('node:path');
const dotenv = require('dotenv');
const { z } = require('zod');

dotenv.config({ path: path.resolve(__dirname, '../../.env'), quiet: true });

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(5000),
  DATABASE_URL: z.string().url(),
  TEST_DATABASE_URL: z.string().url(),
  JWT_ACCESS_SECRET: z.string().min(32, 'must be at least 32 characters'),
  ADMIN_INVITE_CODE: z.string().min(1),
  WEB_ORIGIN: z.string().url(),
  // Password reset links (src/utils/resetPageUrl.js). 'auto' (development only) = this backend's
  // temporary page at this PC's current LAN IP.
  //   APP_RESET_URL: app users (opened on the phone). Default auto.
  //   WEB_RESET_URL: NGO / admin accounts (the web portal's page). Default <WEB_ORIGIN>/reset-password.
  APP_RESET_URL: z.union([z.literal('auto'), z.string().url()]).default('auto'),
  WEB_RESET_URL: z.union([z.literal('auto'), z.string().url()]).optional(),
  STORAGE_DRIVER: z.enum(['local']).default('local'),
  UPLOAD_DIR: z.string().trim().min(1).default('uploads'),
  PAYMENT_GATEWAY: z.string().trim().min(1).default('mock'),
  PAYMENT_WEBHOOK_SECRET: z.string().min(16, 'must be at least 16 characters').optional(),
  EMAIL_MODE: z.enum(['console', 'smtp']).default('console'),
  EMAIL_FROM: z.string().min(1).default('Cipher <no-reply@cipher.pk>'),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_SECURE: z.enum(['true', 'false']).default('false'),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  // Email OTP before sign-up: HMAC key for stored codes, and the key for verification tokens.
  OTP_SECRET: z.string().min(32, 'must be at least 32 characters'),
  EMAIL_VERIFY_SECRET: z.string().min(32, 'must be at least 32 characters'),
  OTP_TTL_SECONDS: z.coerce.number().int().positive().default(600),
  OTP_RESEND_SECONDS: z.coerce.number().int().nonnegative().default(60),
  OTP_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
}).superRefine((e, ctx) => {
  // Each key must be different, so a verification token can never pass as a login token.
  const secrets = [e.JWT_ACCESS_SECRET, e.OTP_SECRET, e.EMAIL_VERIFY_SECRET];
  if (new Set(secrets).size !== secrets.length) {
    ctx.addIssue({
      code: 'custom',
      path: ['EMAIL_VERIFY_SECRET'],
      message: 'JWT_ACCESS_SECRET, OTP_SECRET and EMAIL_VERIFY_SECRET must all be different',
    });
  }
  if (e.NODE_ENV === 'production') {
    for (const key of ['APP_RESET_URL', 'WEB_RESET_URL']) {
      if (e[key] === 'auto') {
        ctx.addIssue({ code: 'custom', path: [key], message: 'must be the real https URL in production, not auto' });
      }
    }
  }
  if (e.EMAIL_MODE !== 'smtp' || e.NODE_ENV === 'test') return;
  if (!e.SMTP_HOST) ctx.addIssue({ code: 'custom', path: ['SMTP_HOST'], message: 'is required when EMAIL_MODE=smtp' });
  if (Boolean(e.SMTP_USER) !== Boolean(e.SMTP_PASS)) {
    ctx.addIssue({ code: 'custom', path: ['SMTP_PASS'], message: 'SMTP_USER and SMTP_PASS must be set together' });
  }
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  const details = parsed.error.issues
    .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
    .join('\n');
  // Fail fast: the app cannot run with a broken configuration.
  throw new Error(`Invalid environment configuration (check your .env file):\n${details}`);
}

const env = parsed.data;
const isTest = env.NODE_ENV === 'test';

const config = Object.freeze({
  env: env.NODE_ENV,
  isTest,
  isProduction: env.NODE_ENV === 'production',
  port: env.PORT,
  host: '0.0.0.0',
  apiPrefix: '/api/v1',
  // Jest sets NODE_ENV=test, so tests always hit cipher_db_test.
  databaseUrl: isTest ? env.TEST_DATABASE_URL : env.DATABASE_URL,
  testDatabaseUrl: env.TEST_DATABASE_URL,
  jwtAccessSecret: env.JWT_ACCESS_SECRET,
  adminInviteCode: env.ADMIN_INVITE_CODE,
  webOrigin: env.WEB_ORIGIN,
  appResetUrl: env.APP_RESET_URL,
  webResetUrl: env.WEB_RESET_URL ?? new URL('/reset-password', env.WEB_ORIGIN).toString(),
  otp: Object.freeze({
    secret: env.OTP_SECRET,
    verifySecret: env.EMAIL_VERIFY_SECRET,
    ttlSeconds: env.OTP_TTL_SECONDS,
    resendSeconds: env.OTP_RESEND_SECONDS,
    maxAttempts: env.OTP_MAX_ATTEMPTS,
    // 5 codes per email per 15 minutes, app and NGO sign-up together (portal contract).
    sendsPerEmail: 5,
    sendsWindowSeconds: 15 * 60,
    sendsPerIpPerHour: 20,
    verificationTokenSeconds: 30 * 60,
  }),
  storage: Object.freeze({
    driver: env.STORAGE_DRIVER,
    // Tests never touch the real uploads/ folder; their files go to a temp dir that
    // tests/globalTeardown.js deletes.
    uploadDir: isTest
      ? path.join(os.tmpdir(), 'cipher-backend-test-uploads')
      : path.resolve(__dirname, '../..', env.UPLOAD_DIR),
  }),
  payments: Object.freeze({
    gateway: env.PAYMENT_GATEWAY,
    webhookSecret: env.PAYMENT_WEBHOOK_SECRET || null,
  }),
  email: Object.freeze({
    // Tests never send real email, whatever .env says.
    mode: isTest ? 'console' : env.EMAIL_MODE,
    from: env.EMAIL_FROM,
    smtp: Object.freeze({
      host: env.SMTP_HOST || null,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE === 'true',
      user: env.SMTP_USER || null,
      pass: env.SMTP_PASS || null,
    }),
  }),
});

module.exports = config;
