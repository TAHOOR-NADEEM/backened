'use strict';

/**
 * An expected, user-facing error. The central error handler turns it into
 *   { success: false, error: { code, message, fields? } } with the given HTTP status.
 * `code` must be one of the strings in ERROR_CODES (spec section 9).
 */
class AppError extends Error {
  /**
   * @param {number} status HTTP status code
   * @param {string} code   error.code from spec section 9
   * @param {string} message shown to the end user as-is
   * @param {Record<string, string>} [fields] per-field messages keyed by request field name
   * @param {{ retryAfter?: number }} [options] retryAfter: seconds, sent as the Retry-After header
   */
  constructor(status, code, message, fields, options = {}) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    if (fields && Object.keys(fields).length > 0) this.fields = fields;
    if (Number.isFinite(options.retryAfter)) this.retryAfter = Math.max(1, Math.ceil(options.retryAfter));
  }
}

module.exports = AppError;
