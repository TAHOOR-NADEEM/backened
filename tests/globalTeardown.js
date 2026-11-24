'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

// Remove the temp upload folder used by tests (see config.storage.uploadDir for NODE_ENV=test).
module.exports = async () => {
  await fs.rm(path.join(os.tmpdir(), 'cipher-backend-test-uploads'), { recursive: true, force: true });
};
