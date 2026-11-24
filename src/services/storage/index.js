'use strict';

/**
 * File storage for encrypted evidence. The bytes are stored exactly as received
 * (already AES-256-GCM encrypted on the phone); the server never decrypts.
 *
 * Every driver implements:
 *   save(key, tempFilePath)  move/upload a finished temp file to `key`
 *   open(key)                -> { stream, size } | null when missing
 *   remove(key)              delete; a missing file is not an error
 *   tempDir                  local folder where multer writes uploads before save()
 *
 * Driver chosen with STORAGE_DRIVER (default "local"). To add an S3-compatible driver,
 * create drivers/s3.js with the same functions and register it below.
 */

const config = require('../../config');

const DRIVERS = {
  local: () => require('./drivers/local'),
};

const factory = DRIVERS[config.storage.driver];
if (!factory) throw new Error(`Unknown STORAGE_DRIVER "${config.storage.driver}"`);
const driver = factory();

/** storage_key for an evidence file: <user_id>/<evidence_id>.bin */
const evidenceKey = (userId, evidenceId) => `${userId}/${evidenceId}.bin`;

module.exports = {
  save: driver.save,
  open: driver.open,
  remove: driver.remove,
  tempDir: driver.tempDir,
  evidenceKey,
};
