'use strict';

const db = require('../db');

/** The spec section 4 User, in the spec's key order. */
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

/** null if the account has no user profile. Pass the transaction client inside one. */
async function buildUser(accountId, executor = db) {
  const { rows } = await executor.query(USER_SQL, [accountId]);
  return toUser(rows[0]);
}

module.exports = { buildUser, toUser };
