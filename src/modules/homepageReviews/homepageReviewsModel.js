const { query } = require('../../config/db');

const SECTION_SETTINGS_KEY = 'homepage_reviews_section';
const DEMO_TEMPLATE_SETTINGS_KEY = 'homepage_reviews_demo_template';

const DEFAULT_SECTION = {
  enabled: true,
  subtitle: 'TESTIMONIALS',
  title: 'VOICES OF OUR CUSTOMERS',
};

const FACTORY_DEMO_TEMPLATE = {
  section: {
    enabled: true,
    subtitle: 'TESTIMONIALS',
    title: 'VOICES OF PLAY',
  },
  reviews: [
    {
      author_name: 'Aarav Sharma',
      author_role: 'Parent, Mumbai',
      avatar_url: '',
      quote:
        'My son has not put the 4WD drift RC car down since it arrived. Battery life, build quality, and speed easily beat everything else we tried.',
      rating: 5,
    },
    {
      author_name: 'Priya Nair',
      author_role: 'Verified Buyer, Bengaluru',
      avatar_url: '',
      quote:
        'Ordered gifts for my nephew’s birthday and they arrived super fast in neat packaging. Every toy feels sturdy, safe, and worth the price.',
      rating: 5,
    },
    {
      author_name: 'Rohan Mehta',
      author_role: 'RC Hobbyist, Pune',
      avatar_url: '',
      quote:
        'I have been searching for a reliable Indian store for quality RC toys for YEARS. So glad I finally found Provoke Playtech!',
      rating: 5,
    },
    {
      author_name: 'Sneha Kapoor',
      author_role: 'Verified Buyer, Delhi',
      avatar_url: '',
      quote:
        'The educational building kits kept our kids happily busy for hours without screens. Ordering again for the holiday season.',
      rating: 5,
    },
    {
      author_name: 'Vikram Rao',
      author_role: 'Reseller Partner, Hyderabad',
      avatar_url: '',
      quote:
        'Consistent stock, transparent pricing, and responsive support every single time. Our customers love the quality of this catalog.',
      rating: 5,
    },
  ],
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
        is_demo      TINYINT(1) DEFAULT 0,
        created_at   DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at   DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_hr_active_sort (is_active, sort_order, id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    try {
      await query('ALTER TABLE homepage_reviews ADD COLUMN is_demo TINYINT(1) DEFAULT 0');
    } catch (_) {
      // Ignore if column already exists
    }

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

    const existingDemo = await query(
      'SELECT setting_key FROM settings WHERE setting_key = ? LIMIT 1',
      [DEMO_TEMPLATE_SETTINGS_KEY]
    );
    if (!existingDemo || existingDemo.length === 0) {
      await query(
        `INSERT INTO settings (setting_key, setting_value, setting_group, description)
         VALUES (?, ?, 'general', 'Editable demo template for homepage reviews')`,
        [DEMO_TEMPLATE_SETTINGS_KEY, JSON.stringify(FACTORY_DEMO_TEMPLATE)]
      );
    }
  } catch (err) {
    console.warn('[HomepageReviewsModel] Table init warning:', err.message);
  }
}

module.exports = {
  SECTION_SETTINGS_KEY,
  DEMO_TEMPLATE_SETTINGS_KEY,
  DEFAULT_SECTION,
  FACTORY_DEMO_TEMPLATE,
  initHomepageReviewsTable,
};
