'use strict';

const { Router } = require('express');
const alertsController = require('../controllers/alerts.controller');
const validate = require('../middleware/validate');
const { requireAuth, ROLES } = require('../middleware/requireAuth');
const v = require('../validators/alerts.validators');

// Mounted at /api/v1/alerts. Every route: Bearer token, app users only.
const router = Router();
router.use(requireAuth([ROLES.USER]));

router.post('/sos', validate({ body: v.sosBody }), alertsController.triggerSos); // B1
router.get('/', validate({ query: v.listQuery }), alertsController.listAlerts); // C11
router.get('/:id', alertsController.getAlert); // C12

module.exports = router;
