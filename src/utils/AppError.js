'use strict';

/** Expected error; the central error handler sends it as the failure envelope. */
class AppError extends Error {
  /**
   * @param {string} code    one of ERROR_CODES
   * @param {string} message shown to the end user as-is
   * @param {Record<string, string>} [fields] keyed by request field name
   * @param {{ retryAfter?: number }} [options] seconds, sent as the Retry-After header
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
