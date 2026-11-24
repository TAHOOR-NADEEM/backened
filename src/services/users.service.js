'use strict';

/**
 * Profile & settings for the logged-in app user (spec section 6, C1-C5).
 */

const db = require('../db');
const AppError = require('../utils/AppError');
const ERROR_CODES = require('../utils/errorCodes');
const { buildUser } = require('./user.service');
const { listContacts, replaceContacts } = require('./emergencyContacts.service');

// C2: API field -> user_profiles column (email lives in accounts and is handled separately).
const PROFILE_COLUMNS = {
  fullName: 'full_name',
  age: 'age',
  gender: 'gender',
  nationality: 'nationality',
  province: 'province',
  city: 'city',
  address: 'address',
  cnic: 'cnic',
};

/** The token's account no longer exists (or is not an app user): end the session. */
const sessionGone = () =>
  new AppError(401, ERROR_CODES.INVALID_TOKEN, 'Your session is not valid. Please log in again.');

const emailTaken = () =>
  new AppError(409, ERROR_CODES.EMAIL_TAKEN, 'This email is already registered. Try logging in.', {
    email: 'This email is already registered',
  });

const cnicTaken = () =>
  new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'This CNIC is already registered.', {
    cnic: 'This CNIC is already registered',
  });

const toPermissions = (row) => ({
  camera: row.camera,
  microphone: row.microphone,
  helplineSharing: row.helpline_sharing,
});

async function readPermissions(executor, userId) {
  const { rows } = await executor.query(
    'SELECT camera, microphone, helpline_sharing FROM user_permissions WHERE user_id = $1',
    [userId],
  );
  // Every registered user has a row; fall back to "nothing allowed" just in case.
  return rows[0] ? toPermissions(rows[0]) : { camera: false, microphone: false, helplineSharing: false };
}

async function requireUser(userId, executor = db) {
  const user = await buildUser(userId, executor);
  if (!user) throw sessionGone();
  return user;
}

/** C1 */
async function getMe(userId) {
  const [user, emergencyContacts, permissions] = await Promise.all([
    requireUser(userId),
    listContacts(db, userId),
    readPermissions(db, userId),
  ]);
  return { user, emergencyContacts, permissions };
}

/** C2: partial update of the nine profile fields. */
async function updateProfile(userId, changes) {
  try {
    return await db.withTransaction(async (tx) => {
      const { rows } = await tx.query(
        'SELECT email FROM accounts WHERE id = $1 FOR UPDATE',
        [userId],
      );
      if (!rows[0]) throw sessionGone();

      if (changes.email !== undefined && changes.email !== rows[0].email.toLowerCase()) {
        const taken = await tx.query(
          'SELECT 1 FROM accounts WHERE lower(email) = $1 AND id <> $2',
          [changes.email, userId],
        );
        if (taken.rowCount > 0) throw emailTaken();
        // A new address has not been verified.
        await tx.query(
          'UPDATE accounts SET email = $1, is_verified = FALSE, updated_at = now() WHERE id = $2',
          [changes.email, userId],
        );
      }

      const sets = [];
      const values = [];
      for (const [field, column] of Object.entries(PROFILE_COLUMNS)) {
        if (changes[field] === undefined) continue;
        values.push(changes[field]);
        sets.push(`${column} = $${values.length}`);
      }
      if (sets.length > 0) {
        values.push(userId);
        const result = await tx.query(
          `UPDATE user_profiles SET ${sets.join(', ')} WHERE account_id = $${values.length}`,
          values,
        );
        if (result.rowCount === 0) throw sessionGone();
        await tx.query('UPDATE accounts SET updated_at = now() WHERE id = $1', [userId]);
      }

      return { user: await requireUser(userId, tx) };
    });
  } catch (err) {
    if (err.code === '23505' && err.constraint === 'accounts_email_uq') throw emailTaken();
    if (err.code === '23505' && err.constraint === 'user_profiles_cnic_key') throw cnicTaken();
    throw err;
  }
}

/** C3 */
async function updateEmergencyContacts(userId, contacts) {
  const emergencyContacts = await db.withTransaction((tx) => replaceContacts(tx, userId, contacts));
  return { emergencyContacts };
}

/** C4 */
async function updatePermissions(userId, { camera, microphone, helplineSharing }) {
  const { rows } = await db.query(
    `INSERT INTO user_permissions (user_id, camera, microphone, helpline_sharing, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (user_id) DO UPDATE
       SET camera = EXCLUDED.camera,
           microphone = EXCLUDED.microphone,
           helpline_sharing = EXCLUDED.helpline_sharing,
           updated_at = now()
     RETURNING camera, microphone, helpline_sharing`,
    [userId, camera, microphone, helplineSharing],
  );
  return { permissions: toPermissions(rows[0]) };
}

/** C5: only a true/false flag; no face data ever reaches the server. */
async function setFaceEnrollment(userId, enrolled) {
  const result = await db.query(
    'UPDATE user_profiles SET face_enrolled = $1 WHERE account_id = $2',
    [enrolled, userId],
  );
  if (result.rowCount === 0) throw sessionGone();
  return { user: await requireUser(userId) };
}

module.exports = { getMe, updateProfile, updateEmergencyContacts, updatePermissions, setFaceEnrollment };
