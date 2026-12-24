const express = require('express');
const multer = require('multer');
const router = express.Router();
const controller = require('./homepageReviewsController');
const { authMiddleware } = require('../../middleware/auth');
const roleGuard = require('../../middleware/roleGuard');
const activityLogger = require('../../middleware/activityLogger');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype && file.mimetype.startsWith('image/')) return cb(null, true);
    return cb(new Error('Only image files are allowed.'));
  },
});

// Public
router.get('/', controller.getPublicHomepageReviews);

// Admin
router.get('/admin', authMiddleware, roleGuard('admin', 'superadmin'), controller.getAdminHomepageReviews);
router.put(
  '/admin/section',
  authMiddleware,
  roleGuard('admin', 'superadmin'),
  activityLogger('homepage_reviews', 'update_section_config'),
  controller.updateSectionConfig
);
router.put(
  '/admin/demo-template',
  authMiddleware,
  roleGuard('admin', 'superadmin'),
  activityLogger('homepage_reviews', 'update_demo_template'),
  controller.updateDemoTemplate
);
router.post(
  '/admin/demo/load',
  authMiddleware,
  roleGuard('admin', 'superadmin'),
  activityLogger('homepage_reviews', 'load_demo_reviews'),
  controller.loadDemoReviews
);
router.post(
  '/admin/demo/reset',
  authMiddleware,
  roleGuard('admin', 'superadmin'),
  activityLogger('homepage_reviews', 'reset_demo_reviews'),
  controller.resetDemoReviews
);
router.post(
  '/admin/upload-avatar',
  authMiddleware,
  roleGuard('admin', 'superadmin'),
  upload.single('avatar'),
  controller.uploadAvatar
);
router.put(
  '/admin/reorder',
  authMiddleware,
  roleGuard('admin', 'superadmin'),
  activityLogger('homepage_reviews', 'reorder_reviews'),
  controller.reorderReviews
);
router.post(
  '/admin',
  authMiddleware,
  roleGuard('admin', 'superadmin'),
  activityLogger('homepage_reviews', 'create_review'),
  controller.createReview
);
router.put(
  '/admin/:id',
  authMiddleware,
  roleGuard('admin', 'superadmin'),
  activityLogger('homepage_reviews', 'update_review'),
  controller.updateReview
);
router.delete(
  '/admin/:id',
  authMiddleware,
  roleGuard('admin', 'superadmin'),
  activityLogger('homepage_reviews', 'delete_review'),
  controller.deleteReview
);

module.exports = router;
