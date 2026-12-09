'use strict';

/**
 * SOS alert history: C11 list, C12 details.
 *
 * Triggering an SOS (spec B1) is out of scope for this project: alerts exist only as
 * history (seeded by scripts/seed.js, or inserted directly by tests).
 *
 * SosAlert (spec section 5):
 * { id, createdAt, triggerType, channel, status, recipients: [{ name, phone, status }],
 *   location: { lat, lng, address } | null, message, smsCost, evidenceId }
 */

const db = require('../db');
const AppError = require('../utils/AppError');
const ERROR_CODES = require('../utils/errorCodes');
const { toMoney, toIso } = require('../utils/mapper');
const { buildEvidenceForAlert } = require('./evidence.service');

const DEFAULT_PAGE_SIZE = 50;

const notFound = () => new AppError(404, ERROR_CODES.NOT_FOUND, 'This alert was not found.');

// ------------------------------------------------------------------ mapping

const ALERT_COLUMNS = `id, created_at, trigger_type, channel, status, latitude, longitude,
                       location_address, message, sms_cost`;

function toAlert(row, recipients, evidenceId) {
  return {
    id: row.id,
    createdAt: toIso(row.created_at),
    triggerType: row.trigger_type,
    channel: row.channel,
    status: row.status,
    recipients: recipients.map((r) => ({ name: r.name, phone: r.phone, status: r.status })),
    location:
      row.latitude === null || row.latitude === undefined
        ? null
        : { lat: Number(row.latitude), lng: Number(row.longitude), address: row.location_address ?? null },
    message: row.message,
    smsCost: toMoney(row.sms_cost),
    evidenceId: evidenceId ?? null,
  };
}

/** Map alert rows to SosAlerts, loading recipients and evidence ids in 2 queries (no N+1). */
async function hydrateAlerts(executor, rows) {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const [recipientsRes, evidenceRes] = await Promise.all([
    // Recipient ids are uuidv7 (time-ordered) and inserted in slot order, so ORDER BY id
    // returns them as slot 1, slot 2.
    executor.query(
      'SELECT alert_id, name, phone, status FROM alert_recipients WHERE alert_id = ANY($1) ORDER BY id',
      [ids],
    ),
    executor.query(
      `SELECT DISTINCT ON (alert_id) alert_id, id
         FROM evidence WHERE alert_id = ANY($1)
        ORDER BY alert_id, (source = 'sos') DESC, created_at`,
      [ids],
    ),
  ]);
  const recipientsByAlert = new Map(ids.map((id) => [id, []]));
  for (const r of recipientsRes.rows) recipientsByAlert.get(r.alert_id).push(r);
  const evidenceByAlert = new Map(evidenceRes.rows.map((e) => [e.alert_id, e.id]));
  return rows.map((row) => toAlert(row, recipientsByAlert.get(row.id), evidenceByAlert.get(row.id)));
}

/** One SosAlert of the user, or null. */
async function buildAlert(alertId, userId, executor = db) {
  const { rows } = await executor.query(
    `SELECT ${ALERT_COLUMNS} FROM sos_alerts WHERE id = $1 AND user_id = $2`,
    [alertId, userId],
  );
  const [alert] = await hydrateAlerts(executor, rows);
  return alert ?? null;
}

// ------------------------------------------------------------------ C11 / C12

/**
 * C11: newest first, keyset pagination by (created_at, id).
 * @returns {Promise<{ alerts: object[], nextCursor: string|null }>}
 */
async function listAlerts(userId, { limit = DEFAULT_PAGE_SIZE, cursor = null } = {}) {
  const params = [userId];
  let after = '';
  if (cursor) {
    const { rows } = await db.query(
      'SELECT created_at, id FROM sos_alerts WHERE id = $1 AND user_id = $2',
      [cursor, userId],
    );
    if (!rows[0]) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'The list position is not valid.', {
        cursor: 'Invalid cursor',
      });
    }
    params.push(rows[0].created_at, rows[0].id);
    after = 'AND (created_at, id) < ($2, $3)';
  }
  params.push(limit + 1);
  const { rows } = await db.query(
    `SELECT ${ALERT_COLUMNS} FROM sos_alerts
      WHERE user_id = $1 ${after}
      ORDER BY created_at DESC, id DESC
      LIMIT $${params.length}`,
    params,
  );
  const page = rows.slice(0, limit);
  return {
    alerts: await hydrateAlerts(db, page),
    nextCursor: rows.length > limit ? page[page.length - 1].id : null,
  };
}

/** C12: { alert, evidence | null }; another user's alert is 404 (never 403). */
async function getAlertDetails(userId, alertId) {
  const alert = await buildAlert(alertId, userId);
  if (!alert) throw notFound();
  const evidence = await buildEvidenceForAlert(alertId, userId);
  return { alert, evidence };
}

module.exports = {
  buildAlert,
  hydrateAlerts,
  toAlert,
  listAlerts,
  getAlertDetails,
  DEFAULT_PAGE_SIZE,
};
