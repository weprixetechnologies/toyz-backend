const express = require('express');
const router = express.Router();
const inventoryWebhookController = require('./inventoryWebhookController');
const { authMiddleware } = require('../../middleware/auth');
const roleGuard = require('../../middleware/roleGuard');
const activityLogger = require('../../middleware/activityLogger');

// Outward webhook endpoint (public POST; maps incoming JSON keys using saved config)
router.post('/webhooks/inventory', inventoryWebhookController.handleInventoryWebhook);

// Admin parameter-name configuration & audit logs
router.get(
  '/admin/webhooks/inventory',
  authMiddleware,
  roleGuard('admin', 'superadmin'),
  inventoryWebhookController.getInventoryWebhookConfig
);
router.put(
  '/admin/webhooks/inventory',
  authMiddleware,
  roleGuard('admin', 'superadmin'),
  activityLogger('webhooks', 'update_inventory_webhook_config'),
  inventoryWebhookController.updateInventoryWebhookConfig
);
router.get(
  '/admin/webhooks/inventory/logs',
  authMiddleware,
  roleGuard('admin', 'superadmin'),
  inventoryWebhookController.getInventoryWebhookLogs
);

module.exports = router;
