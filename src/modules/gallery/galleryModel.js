const { query } = require('../../config/db');

async function initGalleryTable() {
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS gallery_images (
        id              INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        image_url       VARCHAR(500) NOT NULL,
        storage_key     VARCHAR(300) NULL,
        title           VARCHAR(255) NULL,
        alt_text        VARCHAR(300) NULL,
        caption         TEXT NULL,
        description     TEXT NULL,
        category        VARCHAR(100) NULL,
        tags            VARCHAR(500) NULL,
        seo_filename    VARCHAR(200) NULL,
        link_url        VARCHAR(500) NULL,
        width           INT UNSIGNED NULL,
        height          INT UNSIGNED NULL,
        file_size       INT UNSIGNED NULL,
        original_size   INT UNSIGNED NULL,
        mime_type       VARCHAR(80) DEFAULT 'image/avif',
        sort_order      INT DEFAULT 0,
        is_active       TINYINT(1) DEFAULT 1,
        created_at      DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at      DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_gallery_active_sort (is_active, sort_order, id),
        INDEX idx_gallery_category (category)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);
  } catch (err) {
    console.warn('[GalleryModel] Table init warning:', err.message);
  }
}

module.exports = { initGalleryTable };
