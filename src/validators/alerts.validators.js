'use strict';

const { z } = require('zod');
const { GUID_REGEX: GUID, paginationQuery } = require('./common');

const location = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  accuracyM: z.number().nonnegative().optional(), // accepted, not stored (no column)
  address: z.string().trim().min(1).max(255).optional(),
});

/**
 * B1 POST /alerts/sos.
 * Only triggerType is required (400 VALIDATION_ERROR if missing/invalid).
 * The optional fields are deliberately forgiving: an SOS must never be lost because of a
 * malformed optional value, so a bad one is dropped (.catch) instead of failing the request:
 *   clientAlertId -> null (no idempotency), triggeredAt -> server time, location -> null.
 */
const sosBody = z.object({
  triggerType: z.enum(['calculator_pin', 'power_button', 'manual'], {
    error: (iss) => (iss.input === undefined || iss.input === null
      ? 'Trigger type is required'
      : 'Trigger type must be calculator_pin, power_button or manual'),
  }),
  clientAlertId: z.string().trim().regex(GUID).transform((s) => s.toLowerCase()).nullish().catch(null),
  triggeredAt: z.iso.datetime({ offset: true }).nullish().catch(null),
  location: location.nullish().catch(null),
});

// C11 GET /alerts?limit=50&cursor=<id>
const listQuery = paginationQuery;

module.exports = { sosBody, listQuery, GUID };
