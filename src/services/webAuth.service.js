'use strict';

/**
 * Web portal auth for NGO and admin accounts (spec section 7, W1-W5).
 * Tokens: same access JWT as the app; refresh token client 'web' (7 days), returned to the
 * controller separately so it can go into the cipher_rt cookie and never into JSON.
 */

const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const config = require('../config');
const db = require('../db');
const AppError = require('../utils/AppError');
const ERROR_CODES = require('../utils/errorCodes');
const tokenService = require('./token.service');
const sessionService = require('./session.service');
const { buildWebAccount } = require('./webAccount.service');
const verificationToken = require('./emailVerificationToken.service');
const storage = require('./storage');

const BCRYPT_COST = 12;
const INVALID_CREDENTIALS_MESSAGE = 'Incorrect email or password. Please try again.';
const USE_MOBILE_APP_MESSAGE = 'Please use the Cipher mobile app';

let dummyHashPromise;
const dummyHash = () => {
  dummyHashPromise ??= bcrypt.hash('cipher-timing-equaliser', BCRYPT_COST);
  return dummyHashPromise;
};

const emailTaken = () =>
  new AppError(409, ERROR_CODES.EMAIL_TAKEN, 'This email is already registered. Try logging in.', {
    email: 'This email is already registered',
  });
const registrationNumberTaken = () =>
  new AppError(409, ERROR_CODES.REGISTRATION_NUMBER_TAKEN, 'This registration number is already registered.', {
    registrationNumber: 'This registration number is already registered',
  });

/** Web tokens: { tokens (no refreshToken), refreshToken (for the cookie) } */
async function issueWebTokens(executor, account, meta) {
  const { accessToken, refreshToken, accessTokenExpiresIn } = await tokenService.issueTokens(executor, account, {
    client: 'web',
    ...meta,
  });
  return { tokens: { accessToken, accessTokenExpiresIn }, refreshToken };
}

/**
 * W1. Password is checked first; only then is the account type/state revealed, so
 * nobody can probe which emails exist or belong to app users.
 */
async function login({ email, password }, meta) {
  const { rows } = await db.query('SELECT id, password_hash, role, status FROM accounts WHERE lower(email) = $1', [
    email,
  ]);
  const account = rows[0];
  const ok = await bcrypt.compare(password, account ? account.password_hash : await dummyHash());
  if (!account || !ok) throw new AppError(401, ERROR_CODES.INVALID_CREDENTIALS, INVALID_CREDENTIALS_MESSAGE);

  if (account.role === 'user') throw new AppError(403, ERROR_CODES.FORBIDDEN, USE_MOBILE_APP_MESSAGE);
  if (account.status === 'disabled') {
    throw new AppError(403, ERROR_CODES.ACCOUNT_DISABLED, 'Your account has been disabled. Please contact support.');
  }
  // 'pending_approval' NGOs may log in (user decision): they land on their dashboard, which
  // shows the pending status from account.status. ACCOUNT_PENDING is therefore not used.

  return db.withTransaction(async (tx) => {
    await tx.query('UPDATE accounts SET last_login_at = now() WHERE id = $1', [account.id]);
    const issued = await issueWebTokens(tx, account, meta);
    return { account: await buildWebAccount(account.id, tx), ...issued };
  });
}

async function assertEmailFree(executor, email) {
  const { rowCount } = await executor.query('SELECT 1 FROM accounts WHERE lower(email) = $1', [email]);
  if (rowCount > 0) throw emailTaken();
}

/** Map unique-constraint races to the friendly errors. */
function mapUniqueViolation(err) {
  if (err.code !== '23505') return err;
  if (err.constraint === 'accounts_email_uq') return emailTaken();
  if (err.constraint === 'ngo_profiles_registration_number_key') return registrationNumberTaken();
  return err;
}

/**
 * W2. The NGO is created as 'pending_approval' and logged in straight away (user decision):
 * it lands on its dashboard, which shows "pending" until an admin approves it.
 * Requires the emailVerificationToken from POST /web/auth/ngo/signup/verify-otp
 * (403 EMAIL_NOT_VERIFIED / VERIFICATION_EXPIRED), checked before EMAIL_TAKEN and
 * REGISTRATION_NUMBER_TAKEN. The token is used up only when the NGO is created, so the
 * portal can fix another field (e.g. a taken registration number) and resubmit with the
 * same token, without a new code. The account is created with is_verified = TRUE.
 * @param {object} input validated ngoSignupBody
 * @param {object} meta request meta (user agent, ip)
 * @param {{ path: string, size: number, mime: string }|null} [certificate] checked temp file
 */
async function ngoSignup(input, meta, certificate = null) {
  const verified = verificationToken.check(input.emailVerificationToken, input.email, 'ngo_signup');
  await verificationToken.assertUnused(verified);

  await assertEmailFree(db, input.email);
  const { rowCount } = await db.query(
    'SELECT 1 FROM ngo_profiles WHERE lower(registration_number) = lower($1)',
    [input.registrationNumber],
  );
  if (rowCount > 0) throw registrationNumberTaken();

  const passwordHash = await bcrypt.hash(input.password, BCRYPT_COST);
  let certificateKey = null;
  try {
    return await db.withTransaction(async (tx) => {
      await verificationToken.consume(tx, verified); // rolled back if the sign-up fails
      const { rows: [account] } = await tx.query(
        `INSERT INTO accounts (email, password_hash, role, status, is_verified, last_login_at)
         VALUES ($1, $2, 'ngo', 'pending_approval', TRUE, now())
         RETURNING id, role`,
        [input.email, passwordHash],
      );

      if (certificate) {
        certificateKey = storage.evidenceKey(account.id, crypto.randomUUID());
        await storage.save(certificateKey, certificate.path);
      }

      await tx.query(
        `INSERT INTO ngo_profiles
           (account_id, contact_person_name, organization_name, registration_number, phone, city, province,
            address, website, organization_type, year_established, contact_person_designation, helpline_number,
            is_24x7, operating_hours, languages, services, postal_code, coverage_areas,
            certificate_storage_key, certificate_mime, certificate_size_bytes, terms_accepted_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19,
                 $20, $21, $22, now())`,
        [
          account.id, input.contactPersonName, input.organizationName, input.registrationNumber,
          input.phone, input.city, input.province, input.address, input.website,
          input.organizationType, input.yearEstablished, input.contactPersonDesignation, input.helplineNumber,
          input.is24x7, input.operatingHours, input.languages, input.services, input.postalCode,
          input.coverageAreas,
          certificateKey, certificate?.mime ?? null, certificate?.size ?? null,
        ],
      );
      const issued = await issueWebTokens(tx, account, meta);
      return { account: await buildWebAccount(account.id, tx), ...issued };
    });
  } catch (err) {
    if (certificateKey) await storage.remove(certificateKey).catch(() => {});
    throw mapUniqueViolation(err);
  }
}

/** Constant-time comparison (hashing first makes the lengths equal). */
function inviteCodeMatches(given) {
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(config.adminInviteCode)).digest();
  return crypto.timingSafeEqual(a, b);
}

/** W3. Invite-only; the invite is checked before anything about the email is revealed. */
async function adminSignup(input, meta) {
  if (!inviteCodeMatches(input.inviteCode)) {
    throw new AppError(403, ERROR_CODES.INVALID_INVITE_CODE, 'This invite code is not valid.', {
      inviteCode: 'Invalid invite code',
    });
  }
  await assertEmailFree(db, input.email);
  const passwordHash = await bcrypt.hash(input.password, BCRYPT_COST);
  try {
    return await db.withTransaction(async (tx) => {
      const { rows: [account] } = await tx.query(
        `INSERT INTO accounts (email, password_hash, role, status, is_verified, last_login_at)
         VALUES ($1, $2, 'admin', 'active', FALSE, now())
         RETURNING id, role`,
        [input.email, passwordHash],
      );
      await tx.query('INSERT INTO admin_profiles (account_id, name) VALUES ($1, $2)', [account.id, input.name]);
      const issued = await issueWebTokens(tx, account, meta);
      return { account: await buildWebAccount(account.id, tx), ...issued };
    });
  } catch (err) {
    throw mapUniqueViolation(err);
  }
}

/** W4. Same rotation + reuse detection as the app, client 'web'. */
async function refresh(refreshToken, meta) {
  if (!refreshToken) {
    throw new AppError(401, ERROR_CODES.REFRESH_TOKEN_INVALID, 'Your session has ended. Please log in again.');
  }
  const { account, tokens } = await sessionService.rotateRefreshToken({ refreshToken, client: 'web', ...meta });
  const webAccount = await buildWebAccount(account.id);
  if (!webAccount) {
    // Web tokens are only ever issued to ngo/admin accounts; anything else is not a web session.
    throw new AppError(401, ERROR_CODES.REFRESH_TOKEN_INVALID, 'Your session has ended. Please log in again.');
  }
  return {
    tokens: { accessToken: tokens.accessToken, accessTokenExpiresIn: tokens.accessTokenExpiresIn },
    account: webAccount,
    refreshToken: tokens.refreshToken,
  };
}

/** W5. Revoke the cookie's token family (unknown tokens are ignored). */
async function logout(refreshToken) {
  await sessionService.revokeByToken({ refreshToken });
}

module.exports = { login, ngoSignup, adminSignup, refresh, logout, USE_MOBILE_APP_MESSAGE, inviteCodeMatches };
