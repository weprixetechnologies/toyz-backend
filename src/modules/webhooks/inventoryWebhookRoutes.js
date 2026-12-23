const express = require('express');
const router = express.Router();
const inventoryWebhookController = require('./inventoryWebhookController');
const { authMiddleware } = require('../../middleware/auth');
const roleGuard = require('../../middleware/roleGuard');
const activityLogger = require('../../middleware/activityLogger');

// Dedicated BUSY API Connect route for Provoke Play Tech · FY 2026-27 · Inventory
router.post(
  '/webhooks/busy/provoke-play-tech/fy-2026-27/inventory',
  inventoryWebhookController.handleBusyInventoryWebhook
);

// Generic outward webhook endpoint (also validates X-Busy-* headers if provided)
router.post('/webhooks/inventory', inventoryWebhookController.handleInventoryWebhook);

// Admin parameter-name configuration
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

// Admin Bearer Auth Key management (intentionally skips activityLogger so plaintext keys are never logged)
router.post(
  '/admin/webhooks/inventory/auth-key',
  authMiddleware,
  roleGuard('admin', 'superadmin'),
  inventoryWebhookController.generateWebhookAuthKey
);
router.put(
  '/admin/webhooks/inventory/auth-key',
  authMiddleware,
  roleGuard('admin', 'superadmin'),
  inventoryWebhookController.toggleWebhookAuth
);
router.delete(
  '/admin/webhooks/inventory/auth-key',
  authMiddleware,
  roleGuard('admin', 'superadmin'),
  inventoryWebhookController.revokeWebhookAuthKey
);

// Audit logs
router.get(
  '/admin/webhooks/inventory/logs',
  authMiddleware,
  roleGuard('admin', 'superadmin'),
  inventoryWebhookController.getInventoryWebhookLogs
);

module.exports = router;
