'use strict';

/**
 * C7 / C8 evidence uploads. Multipart fields always arrive as strings, so numbers are
 * coerced and empty strings count as "not sent".
 */

const { z } = require('zod');
const { paginationQuery } = require('./common');

const blankToUndefined = (v) => (v === null || (typeof v === 'string' && v.trim() === '') ? undefined : v);

const evidenceType = z.enum(['photo', 'audio'], {
  error: (iss) => (iss.input === undefined ? 'Type is required' : 'Type must be photo or audio'),
});

// C7 only allows the manual buttons and the power-button capture; 'sos' rows come from B1.
const evidenceSource = z.enum(['manual', 'power_button'], {
  error: (iss) => (iss.input === undefined ? 'Source is required' : 'Source must be manual or power_button'),
});

const title = z.preprocess(
  blankToUndefined,
  z.string().trim().min(1).max(100, 'Title must be at most 100 characters').optional(),
);

const durationSec = z.preprocess(
  blankToUndefined,
  z.coerce
    .number({ error: 'Duration must be a number of seconds' })
    .int('Duration must be a whole number of seconds')
    .min(0, 'Duration cannot be negative')
    .max(24 * 60 * 60, 'Duration is too long')
    .optional(),
);

const capturedAt = z.preprocess(
  blankToUndefined,
  z.iso.datetime({ offset: true, error: 'Captured time must be an ISO date' }).optional(),
);

const location = z.preprocess(
  blankToUndefined,
  z.string().trim().min(1).max(255, 'Location must be at most 255 characters').optional(),
);

// Encryption IV, base64 (standard or URL-safe). AES-GCM IVs are 12 bytes = 16 chars.
const iv = z
  .string({ error: (iss) => (iss.input === undefined ? 'IV is required' : 'IV must be text') })
  .trim()
  .min(1, 'IV is required')
  .max(64, 'IV must be at most 64 characters')
  .regex(/^[A-Za-z0-9+/_-]+={0,2}$/, 'IV must be base64');

const evidenceFields = { type: evidenceType, source: evidenceSource, title, durationSec, capturedAt, location };

// C7 multipart: file + these fields
const createEvidenceMultipart = z.object({ ...evidenceFields, iv });

// C7 JSON { type, source } sent by today's app while capture is simulated (no file, no iv).
// TODO(remove): delete together with the JSON branch in evidence.service.createEvidence
// once the app sends multipart.
const createEvidenceJson = z.object(evidenceFields);

// C8 multipart: file + durationSec + iv
const uploadFileBody = z.object({ durationSec, iv });

const listQuery = paginationQuery;

module.exports = { createEvidenceMultipart, createEvidenceJson, uploadFileBody, listQuery };
