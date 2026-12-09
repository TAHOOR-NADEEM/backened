'use strict';

/**
 * WebAccount (spec section 7). organization is null for admins; for NGOs it also carries the
 * portal's extra sign-up fields (migration 003), hasCertificate and approvedAt.
 */

const db = require('../db');
const { toIso } = require('../utils/mapper');

const WEB_ACCOUNT_SQL = `
  SELECT a.id, a.role, a.email, a.status, a.created_at, a.last_login_at,
         n.contact_person_name, n.organization_name, n.registration_number, n.phone,
         n.city, n.province, n.address, n.website,
         n.organization_type, n.year_established, n.contact_person_designation, n.helpline_number,
         n.is_24x7, n.operating_hours, n.languages, n.services, n.postal_code, n.coverage_areas,
         n.certificate_storage_key, n.approved_at,
         ad.name AS admin_name
    FROM accounts a
    LEFT JOIN ngo_profiles n    ON n.account_id = a.id
    LEFT JOIN admin_profiles ad ON ad.account_id = a.id
   WHERE a.id = $1 AND a.role IN ('ngo', 'admin')`;

function toWebAccount(row) {
  if (!row) return null;
  const isNgo = row.role === 'ngo';
  return {
    id: row.id,
    role: row.role,
    name: (isNgo ? row.contact_person_name : row.admin_name) ?? null,
    email: row.email,
    status: row.status,
    organization: isNgo
      ? {
          name: row.organization_name,
          registrationNumber: row.registration_number,
          phone: row.phone,
          city: row.city,
          province: row.province,
          address: row.address,
          website: row.website ?? null,
          // Migration 003 fields (null/[] for older NGOs).
          organizationType: row.organization_type ?? null,
          yearEstablished: row.year_established ?? null,
          contactPersonDesignation: row.contact_person_designation ?? null,
          helplineNumber: row.helpline_number ?? null,
          is24x7: row.is_24x7 ?? false,
          operatingHours: row.operating_hours ?? null,
          languages: row.languages ?? [],
          services: row.services ?? [],
          postalCode: row.postal_code ?? null,
          coverageAreas: row.coverage_areas ?? null,
          hasCertificate: Boolean(row.certificate_storage_key),
          approvedAt: toIso(row.approved_at),
        }
      : null,
    createdAt: toIso(row.created_at),
    lastLoginAt: toIso(row.last_login_at),
  };
}

async function buildWebAccount(accountId, executor = db) {
  const { rows } = await executor.query(WEB_ACCOUNT_SQL, [accountId]);
  return toWebAccount(rows[0]);
}

/** Previous login = start of the second-newest refresh-token family (last_login_at keeps only the latest). */
async function previousWebLoginAt(accountId, executor = db) {
  const { rows } = await executor.query(
    `SELECT min(created_at) AS started
       FROM refresh_tokens
      WHERE account_id = $1 AND client = 'web'
      GROUP BY family_id
      ORDER BY started DESC
      OFFSET 1 LIMIT 1`,
    [accountId],
  );
  return rows[0] ? toIso(rows[0].started) : null;
}

async function buildWelcome(account, executor = db) {
  const firstName = (account.name || '').trim().split(/\s+/)[0] || 'there';
  const pending = account.role === 'ngo' && account.status === 'pending_approval';
  return {
    title: `Welcome, ${firstName}`,
    subtitle: account.role === 'ngo'
      ? `${account.organization?.name ?? 'Your organisation'} · ${pending ? 'Registration pending approval' : 'NGO partner'}`
      : 'Cipher · Administrator',
    lastLoginAt: await previousWebLoginAt(account.id, executor),
  };
}

module.exports = { buildWebAccount, toWebAccount, buildWelcome, previousWebLoginAt };
