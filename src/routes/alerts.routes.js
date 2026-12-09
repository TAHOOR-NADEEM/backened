'use strict';

const { Router } = require('express');
const alertsController = require('../controllers/alerts.controller');
const validate = require('../middleware/validate');
const { requireAuth, ROLES } = require('../middleware/requireAuth');
const v = require('../validators/alerts.validators');

// Mounted at /api/v1/alerts. Every route: Bearer token, app users only.
// B1 POST /alerts/sos is out of scope: the app only shows alert history.
const router = Router();
router.use(requireAuth([ROLES.USER]));

router.get('/', validate({ query: v.listQuery }), alertsController.listAlerts); // C11
router.get('/:id', alertsController.getAlert); // C12

module.exports = router;
