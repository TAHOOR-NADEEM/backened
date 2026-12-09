'use strict';

const { Router } = require('express');
const evidenceController = require('../controllers/evidence.controller');
const validate = require('../middleware/validate');
const { evidenceUpload } = require('../middleware/upload');
const { requireAuth, ROLES } = require('../middleware/requireAuth');
const v = require('../validators/evidence.validators');

// Mounted at /api/v1/evidence. Every route: Bearer token, app users only.
// Auth runs before multer, so unauthenticated uploads are rejected before any bytes are stored.
const router = Router();
router.use(requireAuth([ROLES.USER]));

router.get('/', validate({ query: v.listQuery }), evidenceController.list); // C6
// TODO(remove allowJson): JSON is only accepted while the app's capture is simulated.
router.post('/', evidenceUpload({ allowJson: true }), evidenceController.create); // C7
// C8 POST /evidence/:id/file is out of scope (it only uploaded the recording of a B1 SOS).
router.get('/:id/file', evidenceController.download); // C9
router.delete('/:id', evidenceController.remove); // C10

module.exports = router;
