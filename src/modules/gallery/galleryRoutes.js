const express = require('express');
const multer = require('multer');
const router = express.Router();
const galleryController = require('./galleryController');
const { authMiddleware } = require('../../middleware/auth');
const roleGuard = require('../../middleware/roleGuard');
const activityLogger = require('../../middleware/activityLogger');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 15 * 1024 * 1024, // 15 MB per file before AVIF compression
    files: 30,
  },
  fileFilter: (req, file, cb) => {
    if (file.mimetype && file.mimetype.startsWith('image/')) {
      return cb(null, true);
    }
    return cb(new Error('Only image files are allowed.'));
  },
});

// Public Gallery API (Redis-cached)
router.get('/', galleryController.listPublicGallery);

// Admin Gallery Management
router.get(
  '/admin',
  authMiddleware,
  roleGuard('admin', 'superadmin'),
  galleryController.listAdminGallery
);
router.post(
  '/admin/upload',
  authMiddleware,
  roleGuard('admin', 'superadmin'),
  upload.array('images', 30),
  activityLogger('gallery', 'upload_gallery_images'),
  galleryController.uploadGalleryImages
);
router.post(
  '/admin',
  authMiddleware,
  roleGuard('admin', 'superadmin'),
  activityLogger('gallery', 'create_gallery_image'),
  galleryController.createGalleryImage
);
router.put(
  '/admin/reorder',
  authMiddleware,
  roleGuard('admin', 'superadmin'),
  activityLogger('gallery', 'reorder_gallery_images'),
  galleryController.reorderGalleryImages
);
router.put(
  '/admin/:id',
  authMiddleware,
  roleGuard('admin', 'superadmin'),
  activityLogger('gallery', 'update_gallery_image'),
  galleryController.updateGalleryImage
);
router.delete(
  '/admin/:id',
  authMiddleware,
  roleGuard('admin', 'superadmin'),
  activityLogger('gallery', 'delete_gallery_image'),
  galleryController.deleteGalleryImage
);

module.exports = router;
