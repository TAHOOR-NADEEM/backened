'use strict';

/**
 * Evidence file storage, bytes stored as received. Drivers (STORAGE_DRIVER) implement
 * save(key, tempPath), open(key) -> { stream, size } | null, remove(key), tempDir.
 */

const config = require('../../config');

const DRIVERS = {
  local: () => require('./drivers/local'),
};

const factory = DRIVERS[config.storage.driver];
if (!factory) throw new Error(`Unknown STORAGE_DRIVER "${config.storage.driver}"`);
const driver = factory();

const evidenceKey = (userId, evidenceId) => `${userId}/${evidenceId}.bin`;

module.exports = {
  save: driver.save,
  open: driver.open,
  remove: driver.remove,
  tempDir: driver.tempDir,
  evidenceKey,
};
