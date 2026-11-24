'use strict';

/**
 * Local disk driver: files live in <UPLOAD_DIR>/<user_id>/<evidence_id>.bin
 * (uploads/ by default, git-ignored). Temp uploads go to <UPLOAD_DIR>/tmp so that
 * save() is a cheap rename on the same disk.
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const config = require('../../../config');

const root = config.storage.uploadDir;
const tempDir = path.join(root, 'tmp');
fs.mkdirSync(tempDir, { recursive: true });

// Keys are always built by the server (uuid/uuid.bin); refuse anything else so a key can
// never point outside the upload folder.
const KEY_REGEX = /^[0-9a-f-]{36}\/[0-9a-f-]{36}\.bin$/;

function keyToPath(key) {
  if (!KEY_REGEX.test(key)) throw new Error(`Invalid storage key "${key}"`);
  return path.join(root, ...key.split('/'));
}

async function save(key, tempFilePath) {
  const dest = keyToPath(key);
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  try {
    await fsp.rename(tempFilePath, dest);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    // Different disk (custom UPLOAD_DIR setups): copy, then remove the temp file.
    await fsp.copyFile(tempFilePath, dest);
    await fsp.unlink(tempFilePath).catch(() => {});
  }
}

async function open(key) {
  const file = keyToPath(key);
  try {
    const stat = await fsp.stat(file);
    if (!stat.isFile()) return null;
    return { stream: fs.createReadStream(file), size: stat.size };
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function remove(key) {
  try {
    await fsp.unlink(keyToPath(key));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

module.exports = { save, open, remove, tempDir, root };
