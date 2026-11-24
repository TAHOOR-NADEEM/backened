'use strict';

const usersService = require('../services/users.service');
const { sendSuccess } = require('../utils/response');

// C1 GET /users/me
async function getMe(req, res) {
  return sendSuccess(res, await usersService.getMe(req.auth.accountId));
}

// C2 PATCH /users/me
async function updateMe(req, res) {
  return sendSuccess(res, await usersService.updateProfile(req.auth.accountId, req.body));
}

// C3 PUT /users/me/emergency-contacts
async function replaceEmergencyContacts(req, res) {
  return sendSuccess(res, await usersService.updateEmergencyContacts(req.auth.accountId, req.body.contacts));
}

// C4 PATCH /users/me/permissions
async function updatePermissions(req, res) {
  return sendSuccess(res, await usersService.updatePermissions(req.auth.accountId, req.body));
}

// C5 PATCH /users/me/face-enrollment
async function updateFaceEnrollment(req, res) {
  return sendSuccess(res, await usersService.setFaceEnrollment(req.auth.accountId, req.body.enrolled));
}

module.exports = { getMe, updateMe, replaceEmergencyContacts, updatePermissions, updateFaceEnrollment };
