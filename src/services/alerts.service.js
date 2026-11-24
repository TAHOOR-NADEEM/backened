'use strict';

/**
 * SOS alerts: B1 trigger, C11 list, C12 details, delivery updates (webhook).
 *
 * SosAlert (spec section 5):
 * { id, createdAt, triggerType, channel, status, recipients: [{ name, phone, status }],
 *   location: { lat, lng, address } | null, message, smsCost, evidenceId }
 */

const config = require('../config');
const db = require('../db');
const AppError = require('../utils/AppError');
const ERROR_CODES = require('../utils/errorCodes');
const { toMoney, toIso } = require('../utils/mapper');
const { buildWallet } = require('./wallet.service');
const { buildEvidenceForAlert } = require('./evidence.service');
const { sendSms } = require('./sms');

const DEFAULT_PAGE_SIZE = 50;
const SOS_EVIDENCE_TITLE = 'SOS recording';

const notFound = () => new AppError(404, ERROR_CODES.NOT_FOUND, 'This alert was not found.');
const sessionGone = () =>
  new AppError(401, ERROR_CODES.INVALID_TOKEN, 'Your session is not valid. Please log in again.');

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

// ------------------------------------------------------------------ status

/**
 * Overall alert status from its recipients:
 * delivered if at least one contact got it, otherwise pending while any is pending,
 * otherwise undelivered.
 */
async function refreshAlertStatus(executor, alertId) {
  await executor.query(
    `UPDATE sos_alerts a
        SET status = s.status
       FROM (
         SELECT CASE
                  WHEN bool_or(status = 'delivered') THEN 'delivered'
                  WHEN bool_or(status = 'pending') OR count(*) = 0 THEN 'pending'
                  ELSE 'undelivered'
                END::delivery_status AS status
           FROM alert_recipients WHERE alert_id = $1
       ) s
      WHERE a.id = $1`,
    [alertId],
  );
}

// ------------------------------------------------------------------ B1

function sosMessage(fullName, location) {
  const base = `SOS from ${fullName}. I need help. My live location is attached.`;
  if (!location) return base;
  const lat = Number(location.lat.toFixed(6));
  const lng = Number(location.lng.toFixed(6));
  return `${base} https://maps.google.com/?q=${lat},${lng}`;
}

const smsDescription = (n) => `SOS SMS to ${n} contact${n === 1 ? '' : 's'}`;

async function findByClientAlertId(executor, userId, clientAlertId) {
  if (!clientAlertId) return null;
  const { rows } = await executor.query(
    'SELECT id FROM sos_alerts WHERE user_id = $1 AND client_alert_id = $2',
    [userId, clientAlertId],
  );
  return rows[0]?.id ?? null;
}

/** 201 body: { alert, wallet, evidence }. */
async function sosResponse(userId, alertId) {
  const [alert, wallet, evidence] = await Promise.all([
    buildAlert(alertId, userId),
    buildWallet(userId),
    buildEvidenceForAlert(alertId, userId),
  ]);
  return { alert, wallet, evidence };
}

/**
 * B1. Never fails because of low balance (falls back to the internet channel, cost 0).
 * Idempotent per (user, clientAlertId): a repeat returns the first alert, no new SMS
 * and no new deduction.
 * @param {string} userId
 * @param {{ triggerType: string, clientAlertId?: string|null, triggeredAt?: string|null,
 *           location?: { lat: number, lng: number, address?: string|null }|null }} input
 */
async function triggerSos(userId, input) {
  const clientAlertId = input.clientAlertId || null;

  const firstId = await findByClientAlertId(db, userId, clientAlertId);
  if (firstId) return sosResponse(userId, firstId);

  let created;
  try {
    created = await db.withTransaction(async (tx) => {
      // Lock the wallet first. This also serialises SOS requests of the same user, so a
      // parallel retry with the same clientAlertId waits here and then finds the first alert.
      await tx.query('INSERT INTO wallets (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [userId]);
      const { rows: [wallet] } = await tx.query(
        'SELECT balance FROM wallets WHERE user_id = $1 FOR UPDATE',
        [userId],
      );

      const repeatId = await findByClientAlertId(tx, userId, clientAlertId);
      if (repeatId) return { alertId: repeatId, repeat: true };

      const { rows: profileRows } = await tx.query(
        `SELECT p.full_name, COALESCE(perm.helpline_sharing, FALSE) AS helpline_sharing
           FROM user_profiles p
           LEFT JOIN user_permissions perm ON perm.user_id = p.account_id
          WHERE p.account_id = $1`,
        [userId],
      );
      if (!profileRows[0]) throw sessionGone();
      const { full_name: fullName, helpline_sharing: helplineSharing } = profileRows[0];

      const { rows: contacts } = await tx.query(
        'SELECT name, phone FROM emergency_contacts WHERE user_id = $1 ORDER BY slot',
        [userId],
      );
      if (contacts.length === 0) {
        throw new AppError(
          422,
          ERROR_CODES.NO_EMERGENCY_CONTACTS,
          'Add your emergency contacts before sending an SOS.',
        );
      }

      // Money in integer paisa to avoid floating point surprises.
      const costPaisa = Math.round(contacts.length * config.smsCostPerContact * 100);
      const balancePaisa = Math.round(Number(wallet.balance) * 100);
      const viaSms = balancePaisa >= costPaisa;
      const channel = viaSms ? 'sms_and_internet' : 'internet';
      const smsCost = viaSms ? costPaisa / 100 : 0;

      const location = input.location ?? null;
      const message = sosMessage(fullName, location);
      const triggeredAt = input.triggeredAt ?? new Date().toISOString();

      const { rows: [alert] } = await tx.query(
        `INSERT INTO sos_alerts
           (user_id, client_alert_id, trigger_type, channel, status, message,
            latitude, longitude, location_address, sms_cost, shared_with_ngos, triggered_at)
         VALUES ($1, $2, $3, $4, 'pending', $5, $6, $7, $8, $9, $10, $11)
         RETURNING id`,
        [
          userId, clientAlertId, input.triggerType, channel, message,
          location ? location.lat : null,
          location ? location.lng : null,
          location?.address ?? null,
          smsCost,
          // TODO(NGO phase): also queue the alert for partner NGOs (spec B1 step 6).
          helplineSharing,
          triggeredAt,
        ],
      );

      if (viaSms && smsCost > 0) {
        await tx.query(
          'UPDATE wallets SET balance = balance - $1, updated_at = now() WHERE user_id = $2',
          [smsCost, userId],
        );
        await tx.query(
          `INSERT INTO wallet_transactions (user_id, type, amount, status, method, description, alert_id)
           VALUES ($1, 'sms_deduction', $2, 'success', NULL, $3, $4)`,
          [userId, -smsCost, smsDescription(contacts.length), alert.id],
        );
      }

      // Inserted one by one in slot order; uuidv7 ids keep that order for reads.
      const recipients = [];
      for (const c of contacts) {
        const { rows: [r] } = await tx.query(
          `INSERT INTO alert_recipients (id, alert_id, name, phone, status)
           VALUES (uuidv7(), $1, $2, $3, 'pending')
           RETURNING id, phone`,
          [alert.id, c.name, c.phone],
        );
        recipients.push(r);
      }

      // The app uploads the SOS recording into this row later (C8).
      await tx.query(
        `INSERT INTO evidence (user_id, alert_id, type, source, title, upload_status, location, captured_at)
         VALUES ($1, $2, 'audio', 'sos', $3, 'awaiting_upload', $4, $5)`,
        [userId, alert.id, SOS_EVIDENCE_TITLE, location?.address ?? null, triggeredAt],
      );

      return { alertId: alert.id, viaSms, message, recipients };
    });
  } catch (err) {
    // Two requests with the same clientAlertId raced past the checks: return the winner.
    if (err.code === '23505' && String(err.constraint).includes('client_alert_id')) {
      const winnerId = await findByClientAlertId(db, userId, clientAlertId);
      if (winnerId) return sosResponse(userId, winnerId);
    }
    throw err;
  }

  if (!created.repeat) {
    if (created.viaSms) {
      // After COMMIT: money is taken and the alert exists even if the provider is down.
      await deliverSms(created.alertId, created.recipients, created.message);
    }
    // TODO(internet channel): the spec leaves open how "internet" delivery reaches the
    // contacts (WhatsApp Business, email, push...). Until decided, internet-only alerts
    // keep their recipients as 'pending'.
  }

  return sosResponse(userId, created.alertId);
}

async function deliverSms(alertId, recipients, message) {
  const results = await Promise.all(recipients.map((r) => sendSms(r.phone, message)));
  await db.withTransaction(async (tx) => {
    for (let i = 0; i < recipients.length; i += 1) {
      await tx.query(
        `UPDATE alert_recipients SET status = $1, provider_msg_id = $2, updated_at = now() WHERE id = $3`,
        [results[i].status, results[i].providerMsgId, recipients[i].id],
      );
    }
    await refreshAlertStatus(tx, alertId);
  });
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

// ------------------------------------------------------------------ webhook

/**
 * Delivery report from the SMS provider. Returns false when the id is unknown.
 * @param {string} providerMsgId
 * @param {'delivered'|'undelivered'} status
 */
async function applyDeliveryReport(providerMsgId, status) {
  return db.withTransaction(async (tx) => {
    const { rows } = await tx.query(
      `UPDATE alert_recipients SET status = $1, updated_at = now()
        WHERE provider_msg_id = $2
        RETURNING alert_id`,
      [status, providerMsgId],
    );
    if (rows.length === 0) return false;
    for (const alertId of new Set(rows.map((r) => r.alert_id))) {
      await refreshAlertStatus(tx, alertId);
    }
    return true;
  });
}

module.exports = {
  buildAlert,
  hydrateAlerts,
  toAlert,
  sosMessage,
  triggerSos,
  listAlerts,
  getAlertDetails,
  applyDeliveryReport,
  DEFAULT_PAGE_SIZE,
};
