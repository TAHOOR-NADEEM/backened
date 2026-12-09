'use strict';

const { ZodError } = require('zod');
const AppError = require('../utils/AppError');
const ERROR_CODES = require('../utils/errorCodes');
const { sendError } = require('../utils/response');

const GENERIC_MESSAGE = 'Something went wrong. Please try again.';
const REQUEST_PARTS = ['body', 'query', 'params'];
const NOT_FOUND_MESSAGE = 'The requested resource was not found.';

/** zod issues -> { fields, rootMessage }; a whole-body issue has no field and becomes rootMessage. */
function zodFields(err) {
  const fields = {};
  let rootMessage = null;
  for (const issue of err.issues) {
    const path = issue.path.length > 1 && REQUEST_PARTS.includes(issue.path[0])
      ? issue.path.slice(1)
      : issue.path;
    if (path.length === 0) {
      rootMessage ??= 'The request body must be a JSON object.';
      continue;
    }
    const key = path.join('.');
    if (!(key in fields)) fields[key] = issue.message;
  }
  return { fields, rootMessage };
}

function notFoundHandler(req, res) {
  return sendError(res, 404, ERROR_CODES.NOT_FOUND, NOT_FOUND_MESSAGE);
}

/** Express / body-parser 4xx errors -> section 9 codes instead of 500. */
function mapFrameworkError(err) {
  const status = err.status || err.statusCode;
  if (!Number.isInteger(status) || status < 400 || status >= 500) return null;

  if (err.type === 'entity.parse.failed') return [400, ERROR_CODES.VALIDATION_ERROR, 'The request body is not valid JSON.'];
  if (err.type === 'entity.too.large' || status === 413) return [413, ERROR_CODES.FILE_TOO_LARGE, 'The request is too large.'];
  if (status === 415) return [415, ERROR_CODES.UNSUPPORTED_TYPE, 'This request format is not supported.'];
  if (status === 404 || /failed to decode param/i.test(err.message || '')) return [404, ERROR_CODES.NOT_FOUND, NOT_FOUND_MESSAGE];
  return [400, ERROR_CODES.VALIDATION_ERROR, 'The request could not be read.'];
}

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);

  if (err instanceof AppError) {
    if (err.retryAfter) res.set('Retry-After', String(err.retryAfter));
    return sendError(res, err.status, err.code, err.message, err.fields);
  }

  if (err instanceof ZodError) {
    const { fields, rootMessage } = zodFields(err);
    const keys = Object.keys(fields);
    const message = rootMessage
      ?? (keys.length === 1 ? fields[keys[0]] : 'Please correct the highlighted fields.');
    return sendError(res, 400, ERROR_CODES.VALIDATION_ERROR, message, keys.length ? fields : undefined);
  }

  const mapped = mapFrameworkError(err);
  if (mapped) return sendError(res, ...mapped);

  // Unknown error: log it, never leak it.
  console.error(`[error] ${req.method} ${req.originalUrl}`, err);
  return sendError(res, 500, ERROR_CODES.INTERNAL_ERROR, GENERIC_MESSAGE);
}

module.exports = { errorHandler, notFoundHandler, zodFields };
