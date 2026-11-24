'use strict';

/**
 * Success envelope: { success: true, data, message? }.
 * `data` defaults to null for endpoints that return nothing (spec section 2).
 */
function sendSuccess(res, data = null, { status = 200, message } = {}) {
  const body = { success: true, data: data === undefined ? null : data };
  if (message) body.message = message;
  return res.status(status).json(body);
}

/** Failure envelope: { success: false, error: { code, message, fields? } }. */
function sendError(res, status, code, message, fields) {
  const error = { code, message };
  if (fields && Object.keys(fields).length > 0) error.fields = fields;
  return res.status(status).json({ success: false, error });
}

module.exports = { sendSuccess, sendError };
