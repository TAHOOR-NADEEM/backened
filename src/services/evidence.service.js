'use strict';

/**
 * Evidence Vault (C6-C10). Files arrive encrypted and are stored as-is; the server never decrypts.
 * Another user's evidence is 404, never 403, so ids do not leak.
 */

const crypto = require('node:crypto');
const db = require('../db');
const AppError = require('../utils/AppError');
const ERROR_CODES = require('../utils/errorCodes');
const { toIso } = require('../utils/mapper');
const storage = require('./storage');

const EVIDENCE_COLUMNS = `id, type, source, title, captured_at, duration_sec, size_bytes,
                          alert_id, location, upload_status`;

const DEFAULT_TITLES = { photo: 'Photo evidence', audio: 'Audio recording' };

const notFound = () => new AppError(404, ERROR_CODES.NOT_FOUND, 'This evidence was not found.');

const toEvidence = (row) => ({
  id: row.id,
  type: row.type,
  source: row.source,
  title: row.title,
  // capture time; the Vault sorts by it
  createdAt: toIso(row.captured_at),
  durationSec: row.duration_sec ?? null,
  sizeBytes: Number(row.size_bytes), // BIGINT comes back as a string
  encrypted: true,
  alertId: row.alert_id ?? null,
  location: row.location ?? null,
  uploadStatus: row.upload_status,
});

/** The alert's evidence (SOS recording), or null. */
async function buildEvidenceForAlert(alertId, userId, executor = db) {
  const { rows } = await executor.query(
    `SELECT ${EVIDENCE_COLUMNS} FROM evidence
      WHERE alert_id = $1 AND user_id = $2
      ORDER BY (source = 'sos') DESC, created_at
      LIMIT 1`,
    [alertId, userId],
  );
  return rows[0] ? toEvidence(rows[0]) : null;
}

// ------------------------------------------------------------------ C6

/** Newest first by captured_at, keyset pagination. */
async function listEvidence(userId, { limit = 50, cursor = null } = {}) {
  const params = [userId];
  let after = '';
  if (cursor) {
    const { rows } = await db.query('SELECT captured_at, id FROM evidence WHERE id = $1 AND user_id = $2', [
      cursor,
      userId,
    ]);
    if (!rows[0]) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'The list position is not valid.', {
        cursor: 'Invalid cursor',
      });
    }
    params.push(rows[0].captured_at, rows[0].id);
    after = 'AND (captured_at, id) < ($2, $3)';
  }
  params.push(limit + 1);
  const { rows } = await db.query(
    `SELECT ${EVIDENCE_COLUMNS} FROM evidence
      WHERE user_id = $1 ${after}
      ORDER BY captured_at DESC, id DESC
      LIMIT $${params.length}`,
    params,
  );
  const page = rows.slice(0, limit);
  return {
    evidence: page.map(toEvidence),
    nextCursor: rows.length > limit ? page[page.length - 1].id : null,
  };
}

// ------------------------------------------------------------------ C7

async function createEvidence(userId, fields, file) {
  const id = crypto.randomUUID();
  const key = storage.evidenceKey(userId, id);

  await storage.save(key, file.path);
  try {
    const { rows } = await db.query(
      `INSERT INTO evidence
         (id, user_id, type, source, title, duration_sec, size_bytes, storage_key, iv,
          upload_status, location, captured_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'uploaded', $10, COALESCE($11::timestamptz, now()))
       RETURNING ${EVIDENCE_COLUMNS}`,
      [
        id, userId, fields.type, fields.source,
        fields.title ?? DEFAULT_TITLES[fields.type],
        fields.type === 'audio' ? fields.durationSec ?? null : null, // photos have no duration
        file.size, key, fields.iv,
        fields.location ?? null, fields.capturedAt ?? null,
      ],
    );
    return { evidence: toEvidence(rows[0]) };
  } catch (err) {
    await storage.remove(key).catch(() => {});
    throw err;
  }
}

/**
 * TODO(remove): JSON { type, source } while the app's capture is simulated: metadata-only row.
 * Remove with createEvidenceJson and the JSON branch once the app uploads multipart.
 */
async function createEvidenceWithoutFile(userId, fields) {
  const { rows } = await db.query(
    `INSERT INTO evidence
       (user_id, type, source, title, duration_sec, size_bytes, upload_status, location, captured_at)
     VALUES ($1, $2, $3, $4, $5, 0, 'uploaded', $6, COALESCE($7::timestamptz, now()))
     RETURNING ${EVIDENCE_COLUMNS}`,
    [
      userId, fields.type, fields.source,
      fields.title ?? DEFAULT_TITLES[fields.type],
      fields.type === 'audio' ? fields.durationSec ?? null : null,
      fields.location ?? null, fields.capturedAt ?? null,
    ],
  );
  return { evidence: toEvidence(rows[0]) };
}

// ------------------------------------------------------------------ C9

/** 404 when not owned or no file. */
async function openEvidenceFile(userId, evidenceId) {
  const { rows } = await db.query(
    'SELECT storage_key, iv FROM evidence WHERE id = $1 AND user_id = $2',
    [evidenceId, userId],
  );
  const row = rows[0];
  if (!row || !row.storage_key) throw notFound();
  const file = await storage.open(row.storage_key);
  if (!file) throw notFound();
  return { ...file, iv: row.iv };
}

// ------------------------------------------------------------------ C10

async function deleteEvidence(userId, evidenceId) {
  const { rows } = await db.query(
    'DELETE FROM evidence WHERE id = $1 AND user_id = $2 RETURNING storage_key',
    [evidenceId, userId],
  );
  if (!rows[0]) throw notFound();
  if (rows[0].storage_key) {
    try {
      await storage.remove(rows[0].storage_key);
    } catch (err) {
      // The row is gone; an orphaned file is only logged.
      console.error(`[evidence] could not delete file ${rows[0].storage_key}: ${err.message}`);
    }
  }
}

module.exports = {
  EVIDENCE_COLUMNS,
  DEFAULT_TITLES,
  toEvidence,
  buildEvidenceForAlert,
  listEvidence,
  createEvidence,
  createEvidenceWithoutFile,
  openEvidenceFile,
  deleteEvidence,
};
