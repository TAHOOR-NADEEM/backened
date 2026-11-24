'use strict';

const { pipeline } = require('node:stream/promises');
const evidenceService = require('../services/evidence.service');
const { checkEvidenceFile } = require('../middleware/upload');
const AppError = require('../utils/AppError');
const ERROR_CODES = require('../utils/errorCodes');
const { GUID_REGEX } = require('../validators/common');
const v = require('../validators/evidence.validators');
const { sendSuccess } = require('../utils/response');

/** A malformed id is simply "not found" (same answer as someone else's id). */
function evidenceId(req) {
  if (!GUID_REGEX.test(req.params.id)) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'This evidence was not found.');
  return req.params.id.toLowerCase();
}

// C6 GET /evidence
async function list(req, res) {
  return sendSuccess(res, await evidenceService.listEvidence(req.auth.accountId, req.validatedQuery));
}

// C7 POST /evidence
async function create(req, res) {
  if (req.is('multipart/form-data')) {
    const fields = v.createEvidenceMultipart.parse(req.body ?? {});
    checkEvidenceFile(req.file, fields.type);
    return sendSuccess(res, await evidenceService.createEvidence(req.auth.accountId, fields, req.file), { status: 201 });
  }
  // TODO(remove): JSON { type, source } from today's app (capture still simulated).
  const fields = v.createEvidenceJson.parse(req.body ?? {});
  return sendSuccess(res, await evidenceService.createEvidenceWithoutFile(req.auth.accountId, fields), { status: 201 });
}

// C8 POST /evidence/:id/file
async function uploadFile(req, res) {
  const id = evidenceId(req);
  const fields = v.uploadFileBody.parse(req.body ?? {});
  const type = await evidenceService.getOwnedType(req.auth.accountId, id);
  checkEvidenceFile(req.file, type);
  return sendSuccess(res, await evidenceService.uploadSosRecording(req.auth.accountId, id, fields, req.file));
}

// C9 GET /evidence/:id/file -> raw encrypted bytes
async function download(req, res) {
  const file = await evidenceService.openEvidenceFile(req.auth.accountId, evidenceId(req));
  res.status(200).set({
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(file.size),
    'X-Evidence-IV': file.iv ?? '',
    'Cache-Control': 'no-store',
  });
  await pipeline(file.stream, res);
}

// C10 DELETE /evidence/:id
async function remove(req, res) {
  await evidenceService.deleteEvidence(req.auth.accountId, evidenceId(req));
  return sendSuccess(res, null);
}

module.exports = { list, create, uploadFile, download, remove };
