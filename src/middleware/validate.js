'use strict';

/**
 * Validate req.body / req.params / req.query with zod schemas from src/validators.
 * On success the parsed (trimmed, coerced) values replace the originals; req.query is
 * a read-only getter in Express 5, so the parsed query is put on req.validatedQuery.
 * On failure the ZodError goes to the central handler -> 400 VALIDATION_ERROR,
 * with fields keyed by the request field names.
 *
 * @param {{ body?: import('zod').ZodType, params?: import('zod').ZodType, query?: import('zod').ZodType }} schemas
 */
function validate(schemas) {
  return (req, res, next) => {
    if (schemas.body) req.body = schemas.body.parse(req.body ?? {});
    if (schemas.params) req.params = schemas.params.parse(req.params);
    if (schemas.query) req.validatedQuery = schemas.query.parse(req.query);
    next();
  };
}

module.exports = validate;
