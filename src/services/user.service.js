'use strict';

const db = require('../db');

/**
 * The User object from spec section 4, in the spec's key order.
 * accounts (id, email, is_verified, created_at) + user_profiles (the rest).
 * Never includes the password hash.
 */
const USER_SQL = `
  SELECT a.id,
         p.full_name,
         p.age,
         a.email,
         p.gender,
         p.nationality,
         p.province,
         p.city,
         p.address,
         p.cnic,
         a.is_verified,
         p.face_enrolled,
         a.created_at
    FROM accounts a
    JOIN user_profiles p ON p.account_id = a.id
   WHERE a.id = $1`;

/** Shape a joined accounts + user_profiles row as the API User. */
function toUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    fullName: row.full_name,
    age: row.age,
    email: row.email,
    gender: row.gender,
    nationality: row.nationality,
    province: row.province,
    city: row.city,
    address: row.address,
    cnic: row.cnic ? row.cnic : null,
    isVerified: row.is_verified,
    faceEnrolled: row.face_enrolled,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : new Date(row.created_at).toISOString(),
  };
}

/**
 * Load the API User for an account, or null if it has no user profile.
 * @param {string} accountId
 * @param {{ query: Function }} [executor] pool (default) or a transaction client
 */
async function buildUser(accountId, executor = db) {
  const { rows } = await executor.query(USER_SQL, [accountId]);
  return toUser(rows[0]);
}

module.exports = { buildUser, toUser };
