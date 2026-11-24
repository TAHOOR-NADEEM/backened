'use strict';

const alertsService = require('../services/alerts.service');
const AppError = require('../utils/AppError');
const ERROR_CODES = require('../utils/errorCodes');
const { GUID } = require('../validators/alerts.validators');
const { sendSuccess } = require('../utils/response');

// B1 POST /alerts/sos
async function triggerSos(req, res) {
  const result = await alertsService.triggerSos(req.auth.accountId, req.body);
  return sendSuccess(res, result, { status: 201 });
}

// C11 GET /alerts
async function listAlerts(req, res) {
  return sendSuccess(res, await alertsService.listAlerts(req.auth.accountId, req.validatedQuery));
}

// C12 GET /alerts/:id (a malformed id is simply "not found")
async function getAlert(req, res) {
  if (!GUID.test(req.params.id)) {
    throw new AppError(404, ERROR_CODES.NOT_FOUND, 'This alert was not found.');
  }
  return sendSuccess(res, await alertsService.getAlertDetails(req.auth.accountId, req.params.id.toLowerCase()));
}

module.exports = { triggerSos, listAlerts, getAlert };
