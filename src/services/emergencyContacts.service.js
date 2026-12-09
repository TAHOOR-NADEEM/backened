'use strict';

/** Emergency contacts: exactly two per user (slots 1 and 2), different phones. Used by A3 and C3. */

const AppError = require('../utils/AppError');
const ERROR_CODES = require('../utils/errorCodes');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertTwoContacts(contacts) {
  const slots = contacts.map((c) => c.slot).sort();
  if (contacts.length !== 2 || slots[0] !== 1 || slots[1] !== 2) {
    throw new AppError(422, ERROR_CODES.CONTACTS_COUNT, 'Exactly two emergency contacts are required.');
  }
  if (contacts[0].phone === contacts[1].phone) {
    throw new AppError(
      422,
      ERROR_CODES.CONTACTS_COUNT,
      'Your two emergency contacts must have different phone numbers.',
    );
  }
}

const CONTACT_COLUMNS = 'id, slot, name, phone, relationship';

const toContact = (row) => ({
  id: row.id,
  slot: row.slot,
  name: row.name,
  phone: row.phone,
  relationship: row.relationship,
});

async function listContacts(executor, userId) {
  const { rows } = await executor.query(
    `SELECT ${CONTACT_COLUMNS} FROM emergency_contacts WHERE user_id = $1 ORDER BY slot`,
    [userId],
  );
  return rows.map(toContact);
}

/**
 * Inside a transaction. Known ids are kept (an edit). Old rows are deleted first, so swapping
 * phones or slots never trips the UNIQUE constraints.
 */
async function replaceContacts(tx, userId, contacts) {
  assertTwoContacts(contacts);

  const { rows: existing } = await tx.query(
    'SELECT id FROM emergency_contacts WHERE user_id = $1 FOR UPDATE',
    [userId],
  );
  const ownIds = new Set(existing.map((r) => r.id));

  await tx.query('DELETE FROM emergency_contacts WHERE user_id = $1', [userId]);

  const used = new Set();
  for (const c of [...contacts].sort((a, b) => a.slot - b.slot)) {
    const keepId = c.id && UUID_REGEX.test(c.id) && ownIds.has(c.id.toLowerCase()) && !used.has(c.id.toLowerCase())
      ? c.id.toLowerCase()
      : null;
    if (keepId) used.add(keepId);
    await tx.query(
      `INSERT INTO emergency_contacts (id, user_id, slot, name, phone, relationship, updated_at)
       VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, now())`,
      [keepId, userId, c.slot, c.name, c.phone, c.relationship],
    );
  }

  return listContacts(tx, userId);
}

module.exports = { assertTwoContacts, listContacts, replaceContacts, toContact };
