'use strict';

/**
 * Evidence Vault (spec section 6, C6-C10).
 *
 * EvidenceItem:
 * { id, type, source, title, createdAt, durationSec, sizeBytes, encrypted, alertId, location, uploadStatus }
 *
 * Files are encrypted on the phone (AES-256-GCM). The server stores the bytes as-is via
 * services/storage and keeps only metadata + storage_key + iv in the evidence table.
 * Another user's evidence is always 404 NOT_FOUND (never 403, so ids do not leak).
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

/** evidence row -> EvidenceItem */
const toEvidence = (row) => ({
  id: row.id,
  type: row.type,
  source: row.source,
  title: row.title,
  // When the photo/recording was taken (C7 capturedAt); the Vault sorts by it.
  createdAt: toIso(row.captured_at),
  durationSec: row.duration_sec ?? null,
  sizeBytes: Number(row.size_bytes), // BIGINT comes back as a string
  // Files are always encrypted on the phone before upload; the server never decrypts.
  encrypted: true,
  alertId: row.alert_id ?? null,
  location: row.location ?? null,
  uploadStatus: row.upload_status,
});

/** One evidence item of the user, or null. */
async function buildEvidence(evidenceId, userId, executor = db) {
  const { rows } = await executor.query(
    `SELECT ${EVIDENCE_COLUMNS} FROM evidence WHERE id = $1 AND user_id = $2`,
    [evidenceId, userId],
  );
  return rows[0] ? toEvidence(rows[0]) : null;
}

/** The evidence linked to an alert (the SOS recording), or null. */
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

/** Newest first by captured_at, keyset pagination. -> { evidence, nextCursor } */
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

/**
 * Manual capture with a file (multipart).
 * @param {string} userId
 * @param {object} fields validated fields (type, source, title?, durationSec?, capturedAt?, location?, iv)
 * @param {{ path: string, size: number }} file multer temp file
 */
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
 * TODO(remove): JSON form { type, source } that today's app sends while photo/audio capture
 * is simulated (spec note under C7). Creates a metadata-only row (size 0, no file, no iv).
 * Delete this function, createEvidenceJson in the validators and the JSON branch in the
 * controller/route once the app uploads multipart.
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

// ------------------------------------------------------------------ C8

/**
 * Upload the audio for an SOS evidence row created by B1 (status awaiting_upload).
 * @param {string} userId
 * @param {string} evidenceId
 * @param {{ durationSec?: number, iv: string }} fields
 * @param {{ path: string, size: number }} file
 */
async function uploadSosRecording(userId, evidenceId, fields, file) {
  const key = storage.evidenceKey(userId, evidenceId);
  let saved = false;
  try {
    return await db.withTransaction(async (tx) => {
      // Lock: two parallel uploads for the same row cannot both write the file.
      const { rows } = await tx.query(
        'SELECT type, upload_status FROM evidence WHERE id = $1 AND user_id = $2 FOR UPDATE',
        [evidenceId, userId],
      );
      const row = rows[0];
      if (!row) throw notFound();
      if (row.upload_status !== 'awaiting_upload') {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'This recording has already been uploaded.');
      }

      await storage.save(key, file.path);
      saved = true;

      const { rows: [updated] } = await tx.query(
        `UPDATE evidence
            SET size_bytes = $1, storage_key = $2, iv = $3, upload_status = 'uploaded',
                duration_sec = COALESCE($4, duration_sec)
          WHERE id = $5
          RETURNING ${EVIDENCE_COLUMNS}`,
        [file.size, key, fields.iv, fields.durationSec ?? null, evidenceId],
      );
      return { evidence: toEvidence(updated) };
    });
  } catch (err) {
    if (saved) await storage.remove(key).catch(() => {});
    throw err;
  }
}

/** Type of an owned evidence row (needed before the per-type size check in C8), or 404. */
async function getOwnedType(userId, evidenceId) {
  const { rows } = await db.query('SELECT type FROM evidence WHERE id = $1 AND user_id = $2', [evidenceId, userId]);
  if (!rows[0]) throw notFound();
  return rows[0].type;
}

// ------------------------------------------------------------------ C9

/** -> { stream, size, iv } of the encrypted file, or 404 when not owned / no file. */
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

/** Permanently delete the row and its stored file. */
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
      // The row is gone; an orphaned encrypted file is logged rather than failing the request.
      console.error(`[evidence] could not delete file ${rows[0].storage_key}: ${err.message}`);
    }
  }
}

module.exports = {
  EVIDENCE_COLUMNS,
  DEFAULT_TITLES,
  toEvidence,
  buildEvidence,
  buildEvidenceForAlert,
  listEvidence,
  createEvidence,
  createEvidenceWithoutFile,
  uploadSosRecording,
  getOwnedType,
  openEvidenceFile,
  deleteEvidence,
};
