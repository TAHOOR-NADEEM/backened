'use strict';

const { GUID_REGEX: GUID, paginationQuery } = require('./common');

// C11 GET /alerts?limit=50&cursor=<id>
const listQuery = paginationQuery;

module.exports = { listQuery, GUID };
