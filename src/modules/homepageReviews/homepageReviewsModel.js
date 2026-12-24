const { query } = require('../../config/db');

const SECTION_SETTINGS_KEY = 'homepage_reviews_section';

const DEFAULT_SECTION = {
  enabled: true,
  subtitle: 'TESTIMONIALS',
  title: 'VOICES OF OUR CUSTOMERS',
};

async function initHomepageReviewsTable() {
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS homepage_reviews (
        id           INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        author_name  VARCHAR(150) NOT NULL,
        author_role  VARCHAR(150) NULL,
        avatar_url   VARCHAR(500) NULL,
        quote        TEXT NOT NULL,
        rating       TINYINT UNSIGNED DEFAULT 5,
        sort_order   INT DEFAULT 0,
        is_active    TINYINT(1) DEFAULT 1,
        created_at   DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at   DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_hr_active_sort (is_active, sort_order, id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    const existing = await query(
      'SELECT setting_key FROM settings WHERE setting_key = ? LIMIT 1',
      [SECTION_SETTINGS_KEY]
    );
    if (!existing || existing.length === 0) {
      await query(
        `INSERT INTO settings (setting_key, setting_value, setting_group, description)
         VALUES (?, ?, 'general', 'Homepage testimonials section title, subtitle, and visibility')`,
        [SECTION_SETTINGS_KEY, JSON.stringify(DEFAULT_SECTION)]
      );
    }
  } catch (err) {
    console.warn('[HomepageReviewsModel] Table init warning:', err.message);
  }
}

module.exports = {
  SECTION_SETTINGS_KEY,
  DEFAULT_SECTION,
  initHomepageReviewsTable,
};
