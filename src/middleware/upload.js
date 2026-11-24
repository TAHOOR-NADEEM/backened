'use strict';

/**
 * multipart/form-data handling for evidence uploads (C7, C8).
 *
 * multer writes the single "file" part to storage.tempDir with the largest limit (50 MB).
 * The per-type limit (photo 25 MB) is checked afterwards with checkEvidenceFile(), because
 * the "type" field may arrive after the file in the multipart body.
 * Any temp file left behind (validation error, 413, crash) is deleted when the response ends.
 * Multer/busboy errors become AppErrors, so the central handler outputs the envelope.
 */

const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const multer = require('multer');
const storage = require('../services/storage');
const AppError = require('../utils/AppError');
const ERROR_CODES = require('../utils/errorCodes');

const MB = 1024 * 1024;
const MAX_BYTES = { photo: 25 * MB, audio: 50 * MB };
const TOO_LARGE_MESSAGE = 'The file is too large. Photos can be up to 25 MB and audio recordings up to 50 MB.';

const multerUpload = multer({
  storage: multer.diskStorage({
    destination: storage.tempDir,
    filename: (req, file, cb) => cb(null, `${crypto.randomUUID()}.upload`),
  }),
  limits: {
    fileSize: MAX_BYTES.audio,
    files: 1,
    fields: 20,
    fieldSize: 16 * 1024,
    parts: 25,
  },
}).single('file');

function toAppError(err) {
  if (err instanceof AppError) return err;
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') return new AppError(413, ERROR_CODES.FILE_TOO_LARGE, TOO_LARGE_MESSAGE);
    if (err.code === 'LIMIT_UNEXPECTED_FILE' || err.code === 'LIMIT_FILE_COUNT') {
      return new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Send exactly one file in the "file" field.', {
        file: 'Send exactly one file in the "file" field',
      });
    }
    return new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'The upload is not valid.');
  }
  // busboy parse errors ("Unexpected end of form", "Malformed part header") have no code.
  // System errors (disk full, permissions) keep their code and stay 500.
  if (!err.code) return new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'The upload could not be read. Please try again.');
  return err;
}

/** Delete the temp file (if still there) once the response is done. */
function cleanupOnFinish(req, res) {
  let done = false;
  const cleanup = () => {
    if (done || !req.file?.path) return;
    done = true;
    fsp.unlink(req.file.path).catch(() => {}); // already moved by storage.save() -> ENOENT
  };
  res.once('finish', cleanup);
  res.once('close', cleanup);
}

/**
 * Parse a multipart evidence upload.
 * @param {{ allowJson?: boolean }} opts allowJson: also accept application/json (C7 transition)
 */
function evidenceUpload({ allowJson = false } = {}) {
  return (req, res, next) => {
    if (req.is('multipart/form-data')) {
      cleanupOnFinish(req, res);
      multerUpload(req, res, (err) => next(err ? toAppError(err) : undefined));
      return;
    }
    if (allowJson && req.is('application/json')) {
      next();
      return;
    }
    next(new AppError(415, ERROR_CODES.UNSUPPORTED_TYPE, 'Upload the file as multipart/form-data.'));
  };
}

/**
 * After validation: the file must be present, within the limit for its type, and its
 * declared content type must fit (encrypted bytes are usually application/octet-stream).
 * @param {Express.Multer.File|undefined} file
 * @param {'photo'|'audio'} type
 */
function checkEvidenceFile(file, type) {
  if (!file) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Please attach the file.', { file: 'File is required' });
  }
  if (file.size === 0) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'The file is empty.', { file: 'The file is empty' });
  }
  if (file.size > MAX_BYTES[type]) {
    throw new AppError(413, ERROR_CODES.FILE_TOO_LARGE, TOO_LARGE_MESSAGE);
  }
  const mime = (file.mimetype || '').toLowerCase();
  const fits =
    mime === 'application/octet-stream' ||
    (type === 'photo' && mime.startsWith('image/')) ||
    (type === 'audio' && mime.startsWith('audio/'));
  if (!fits) {
    throw new AppError(
      415,
      ERROR_CODES.UNSUPPORTED_TYPE,
      type === 'photo' ? 'This file is not a supported photo.' : 'This file is not a supported audio recording.',
    );
  }
}

// ------------------------------------------------------------------ NGO certificate (W2)

const CERTIFICATE_MAX_BYTES = 5 * MB;
const CERTIFICATE_FIELD = 'registrationCertificate';

const certificateMulter = multer({
  storage: multer.diskStorage({
    destination: storage.tempDir,
    filename: (req, file, cb) => cb(null, `${crypto.randomUUID()}.upload`),
  }),
  limits: { fileSize: CERTIFICATE_MAX_BYTES, files: 1, fields: 40, fieldSize: 16 * 1024, parts: 60 },
}).single(CERTIFICATE_FIELD);

/**
 * W2 accepts JSON (no certificate) or multipart/form-data with an optional
 * "registrationCertificate" file (PDF, JPG or PNG, max 5 MB).
 */
function ngoSignupUpload(req, res, next) {
  if (req.is('multipart/form-data')) {
    cleanupOnFinish(req, res);
    certificateMulter(req, res, (err) => {
      if (!err) return next();
      const mapped = toAppError(err);
      if (mapped.code === ERROR_CODES.FILE_TOO_LARGE) {
        return next(new AppError(413, ERROR_CODES.FILE_TOO_LARGE, 'The certificate is too large. The maximum is 5 MB.', {
          [CERTIFICATE_FIELD]: 'Maximum 5 MB',
        }));
      }
      if (mapped.fields?.file) {
        return next(new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Attach at most one certificate file.', {
          [CERTIFICATE_FIELD]: `Send the file in the "${CERTIFICATE_FIELD}" field`,
        }));
      }
      return next(mapped);
    });
    return;
  }
  if (req.is('application/json')) return next();
  return next(new AppError(415, ERROR_CODES.UNSUPPORTED_TYPE, 'Send the sign-up as JSON or multipart/form-data.'));
}

/**
 * The certificate is a real (unencrypted) document, so check its first bytes instead of
 * trusting the declared type. Returns the detected MIME type.
 */
async function checkCertificateFile(file) {
  if (file.size === 0) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'The certificate file is empty.', {
      [CERTIFICATE_FIELD]: 'The file is empty',
    });
  }
  const handle = await fsp.open(file.path, 'r');
  let head;
  try {
    head = Buffer.alloc(8);
    await handle.read(head, 0, 8, 0);
  } finally {
    await handle.close();
  }
  let mime = null;
  if (head.subarray(0, 4).toString('latin1') === '%PDF') mime = 'application/pdf';
  else if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) mime = 'image/png';
  else if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) mime = 'image/jpeg';
  if (!mime) {
    throw new AppError(415, ERROR_CODES.UNSUPPORTED_TYPE, 'The certificate must be a PDF, JPG or PNG file.', {
      [CERTIFICATE_FIELD]: 'PDF, JPG or PNG only',
    });
  }
  return mime;
}

module.exports = {
  evidenceUpload,
  checkEvidenceFile,
  MAX_BYTES,
  ngoSignupUpload,
  checkCertificateFile,
  CERTIFICATE_FIELD,
  CERTIFICATE_MAX_BYTES,
};
