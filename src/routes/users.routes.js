'use strict';

const { Router } = require('express');
const usersController = require('../controllers/users.controller');
const validate = require('../middleware/validate');
const { requireAuth, ROLES } = require('../middleware/requireAuth');
const v = require('../validators/users.validators');

// Mounted at /api/v1/users. Every route: Bearer token, app users only.
const router = Router();
router.use(requireAuth([ROLES.USER]));

router.get('/me', usersController.getMe); // C1
router.patch('/me', validate({ body: v.updateProfileBody }), usersController.updateMe); // C2
router.put(
  '/me/emergency-contacts',
  validate({ body: v.replaceContactsBody }),
  usersController.replaceEmergencyContacts,
); // C3
router.patch('/me/permissions', validate({ body: v.permissionsBody }), usersController.updatePermissions); // C4
router.patch(
  '/me/face-enrollment',
  validate({ body: v.faceEnrollmentBody }),
  usersController.updateFaceEnrollment,
); // C5

module.exports = router;
