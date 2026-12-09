'use strict';

/**
 * Parsed values replace req.body / req.params. req.query is read-only in Express 5,
 * so the parsed query goes to req.validatedQuery.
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
