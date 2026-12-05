'use strict';

const bcrypt = require('bcryptjs');
const db = require('../db');
const AppError = require('../utils/AppError');
const ERROR_CODES = require('../utils/errorCodes');
const tokenService = require('./token.service');
const { buildUser } = require('./user.service');
const { assertTwoContacts } = require('./emergencyContacts.service');
const verificationToken = require('./emailVerificationToken.service');

const BCRYPT_COST = 12;
const INVALID_CREDENTIALS_MESSAGE = 'Incorrect email or password. Please try again.';
const EMAIL_TAKEN_MESSAGE = 'This email is already registered. Try logging in.';

// Compared against when the email is unknown, so a miss costs the same time as a hit
// (stops attackers from discovering accounts by timing).
let dummyHashPromise;
const dummyHash = () => {
  dummyHashPromise ??= bcrypt.hash('cipher-timing-equaliser', BCRYPT_COST);
  return dummyHashPromise;
};

const invalidCredentials = () =>
  new AppError(401, ERROR_CODES.INVALID_CREDENTIALS, INVALID_CREDENTIALS_MESSAGE);

/**
 * A1 login for app users. Email is already trimmed + lower-cased by the validator.
 * @returns {Promise<{ user: object, tokens: object }>}
 */
async function login({ email, password }, meta) {
  const { rows } = await db.query(
    `SELECT id, password_hash, role, status FROM accounts WHERE lower(email) = $1`,
    [email],
  );
  const account = rows[0];

  const passwordOk = await bcrypt.compare(password, account ? account.password_hash : await dummyHash());

  // Unknown email, wrong password and non-app roles (ngo/admin) all look the same.
  if (!account || !passwordOk || account.role !== 'user') throw invalidCredentials();

  // Only reveal the account state once the password has been proven.
  if (account.status === 'disabled') {
    throw new AppError(
      403,
      ERROR_CODES.ACCOUNT_DISABLED,
      'Your account has been disabled. Please contact support.',
    );
  }

  return db.withTransaction(async (client) => {
    await client.query('UPDATE accounts SET last_login_at = now() WHERE id = $1', [account.id]);
    const tokens = await tokenService.issueTokens(client, account, { client: 'mobile', ...meta });
    const user = await buildUser(account.id, client);
    return { user, tokens };
  });
}

/** A2 check-email: true when no account (any role) uses this email. */
async function isEmailAvailable(email) {
  const { rowCount } = await db.query('SELECT 1 FROM accounts WHERE lower(email) = $1', [email]);
  return rowCount === 0;
}

/**
 * A3 register. Requires the emailVerificationToken from POST /auth/email-otp/verify for the
 * same email (403 EMAIL_NOT_VERIFIED / VERIFICATION_EXPIRED otherwise).
 * One transaction: the token's jti (single use), accounts (is_verified TRUE), user_profiles,
 * 2 emergency_contacts, user_permissions, wallets (0), subscriptions ('none'), then the
 * refresh token.
 */
async function register(input, meta) {
  assertTwoContacts(input.emergencyContacts);
  // Before the email check, so the endpoint does not reveal registered emails to callers
  // who never proved they own one.
  const verified = verificationToken.check(input.emailVerificationToken, input.email);
  await verificationToken.assertUnused(verified);

  // Fast, friendly check; the unique index still guards against races below.
  if (!(await isEmailAvailable(input.email))) throw emailTaken();

  const passwordHash = await bcrypt.hash(input.password, BCRYPT_COST);

  try {
    return await db.withTransaction(async (client) => {
      await verificationToken.consume(client, verified);

      const { rows } = await client.query(
        `INSERT INTO accounts (email, password_hash, role, is_verified)
         VALUES ($1, $2, 'user', TRUE)
         RETURNING id, role`,
        [input.email, passwordHash],
      );
      const account = rows[0];

      await client.query(
        `INSERT INTO user_profiles
           (account_id, full_name, age, gender, nationality, province, city, address, cnic, face_enrolled)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          account.id, input.fullName, input.age, input.gender, input.nationality,
          input.province, input.city, input.address, input.cnic, input.faceEnrolled,
        ],
      );

      for (const c of input.emergencyContacts) {
        await client.query(
          `INSERT INTO emergency_contacts (user_id, slot, name, phone, relationship)
           VALUES ($1, $2, $3, $4, $5)`,
          [account.id, c.slot, c.name, c.phone, c.relationship],
        );
      }

      await client.query(
        `INSERT INTO user_permissions (user_id, camera, microphone, helpline_sharing)
         VALUES ($1, $2, $3, $4)`,
        [account.id, input.permissions.camera, input.permissions.microphone, input.permissions.helplineSharing],
      );

      await client.query('INSERT INTO wallets (user_id, balance) VALUES ($1, 0)', [account.id]);
      await client.query(`INSERT INTO subscriptions (user_id, status) VALUES ($1, 'none')`, [account.id]);

      const tokens = await tokenService.issueTokens(client, account, { client: 'mobile', ...meta });
      const user = await buildUser(account.id, client);
      return { user, tokens };
    });
  } catch (err) {
    if (err.code === '23505' && err.constraint === 'accounts_email_uq') throw emailTaken();
    if (err.code === '23505' && err.constraint === 'user_profiles_cnic_key') {
      // The spec has no dedicated code for a duplicate CNIC; report it as a field error.
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'This CNIC is already registered.', {
        cnic: 'This CNIC is already registered',
      });
    }
    throw err;
  }
}

function emailTaken() {
  return new AppError(409, ERROR_CODES.EMAIL_TAKEN, EMAIL_TAKEN_MESSAGE, {
    email: 'This email is already registered',
  });
}

module.exports = {
  BCRYPT_COST,
  INVALID_CREDENTIALS_MESSAGE,
  login,
  isEmailAvailable,
  register,
  emailTaken,
};
