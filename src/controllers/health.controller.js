'use strict';

const healthService = require('../services/health.service');
const { mapRow } = require('../utils/mapper');
const { sendSuccess } = require('../utils/response');

async function getHealth(req, res) {
  const health = await healthService.getHealth();
  return sendSuccess(res, mapRow(health));
}

module.exports = { getHealth };
