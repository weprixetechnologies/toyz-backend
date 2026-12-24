const path = require('path');
const { v4: uuidv4 } = require('uuid');
const { query } = require('../../config/db');
const redisClient = require('../../config/redis');
const StorageService = require('../../utils/bunnyUpload');
const { optimizeImage, isCompressibleImage } = require('../../utils/imageOptimizer');
const {
  SECTION_SETTINGS_KEY,
  DEMO_TEMPLATE_SETTINGS_KEY,
  DEFAULT_SECTION,
  FACTORY_DEMO_TEMPLATE,
} = require('./homepageReviewsModel');

const CACHE_KEY = 'homepage_reviews:public';
const CACHE_TTL = 3600; // 1 hour

async function invalidateCache() {
  try {
    if (redisClient && redisClient.status === 'ready') {
      await redisClient.del(CACHE_KEY);
    }
  } catch (err) {
    console.warn('[Cache] Failed to invalidate homepage_reviews cache:', err.message);
  }
}

function triggerFrontendRevalidation() {
  const secret = process.env.REVALIDATION_SECRET || 'ecom_policy_secret_2026';
  const frontendUrls = [
    'http://127.0.0.1:3000',
    'http://localhost:3000',
    process.env.FRONTEND_URL,
  ].filter(Boolean);

  for (const baseUrl of frontendUrls) {
    try {
      const url = `${baseUrl.replace(/\/$/, '')}/api/revalidate?secret=${encodeURIComponent(
        secret
      )}&tag=homepage-reviews&path=${encodeURIComponent('/')}`;
      fetch(url, { method: 'POST' }).catch(() => {});
    } catch (_) {}
  }
}

async function bustCaches() {
  await invalidateCache();
  triggerFrontendRevalidation();
}

async function getSectionConfig() {
  try {
    const rows = await query(
      'SELECT setting_value FROM settings WHERE setting_key = ? LIMIT 1',
      [SECTION_SETTINGS_KEY]
    );
    if (rows && rows.length > 0 && rows[0].setting_value) {
      const parsed = JSON.parse(rows[0].setting_value);
      return {
        enabled: parsed.enabled !== false && parsed.enabled !== 0,
        subtitle: typeof parsed.subtitle === 'string' ? parsed.subtitle : DEFAULT_SECTION.subtitle,
        title: typeof parsed.title === 'string' ? parsed.title : DEFAULT_SECTION.title,
      };
    }
  } catch (err) {
    console.warn('[HomepageReviews] Failed to read section config:', err.message);
  }
  return { ...DEFAULT_SECTION };
}

/**
 * GET /api/v1/homepage-reviews (Public, Redis-cached)
 */
async function getPublicHomepageReviews(req, res, next) {
  try {
    try {
      if (redisClient && redisClient.status === 'ready') {
        const cached = await redisClient.get(CACHE_KEY);
        if (cached) {
          const parsed = JSON.parse(cached);
          parsed.meta = { cached: true };
          res.set('Cache-Control', 'public, s-maxage=120, stale-while-revalidate=600');
          return res.json(parsed);
        }
      }
    } catch (_) {}

    const [section, reviews] = await Promise.all([
      getSectionConfig(),
      query(
        `SELECT id, author_name, author_role, avatar_url, quote, rating, sort_order
         FROM homepage_reviews
         WHERE is_active = 1
         ORDER BY sort_order ASC, id ASC`
      ),
    ]);

    const payload = {
      success: true,
      meta: { cached: false },
      data: {
        section,
        reviews: reviews || [],
      },
    };

    try {
      if (redisClient && redisClient.status === 'ready') {
        await redisClient.setex(CACHE_KEY, CACHE_TTL, JSON.stringify(payload));
      }
    } catch (_) {}

    res.set('Cache-Control', 'public, s-maxage=120, stale-while-revalidate=600');
    res.json(payload);
  } catch (error) {
    next(error);
  }
}

async function ensureIsDemoColumn() {
  try {
    await query('ALTER TABLE homepage_reviews ADD COLUMN is_demo TINYINT(1) DEFAULT 0');
  } catch (_) {}
}

function sanitizeDemoTemplate(raw) {
  if (!raw || typeof raw !== 'object') {
    return JSON.parse(JSON.stringify(FACTORY_DEMO_TEMPLATE));
  }
  const sec = raw.section && typeof raw.section === 'object' ? raw.section : {};
  const reviews = Array.isArray(raw.reviews)
    ? raw.reviews
        .map((r) => {
          if (!r || typeof r !== 'object') return null;
          const author_name = String(r.author_name || '').trim().slice(0, 150);
          const quote = String(r.quote || '').trim();
          if (!author_name || !quote) return null;
          return {
            author_name,
            author_role: r.author_role ? String(r.author_role).trim().slice(0, 150) : '',
            avatar_url: r.avatar_url ? String(r.avatar_url).trim().slice(0, 500) : '',
            quote,
            rating: Math.min(5, Math.max(1, parseInt(r.rating, 10) || 5)),
          };
        })
        .filter(Boolean)
    : [];

  return {
    section: {
      enabled: sec.enabled !== false && sec.enabled !== 0,
      subtitle:
        typeof sec.subtitle === 'string'
          ? sec.subtitle.trim().slice(0, 120)
          : FACTORY_DEMO_TEMPLATE.section.subtitle,
      title:
        typeof sec.title === 'string' && sec.title.trim()
          ? sec.title.trim().slice(0, 180)
          : FACTORY_DEMO_TEMPLATE.section.title,
    },
    reviews:
      reviews.length > 0
        ? reviews
        : JSON.parse(JSON.stringify(FACTORY_DEMO_TEMPLATE.reviews)),
  };
}

async function getDemoTemplate() {
  try {
    const rows = await query(
      'SELECT setting_value FROM settings WHERE setting_key = ? LIMIT 1',
      [DEMO_TEMPLATE_SETTINGS_KEY]
    );
    if (rows && rows.length > 0 && rows[0].setting_value) {
      return sanitizeDemoTemplate(JSON.parse(rows[0].setting_value));
    }
  } catch (err) {
    console.warn('[HomepageReviews] Failed to read demo template:', err.message);
  }
  return JSON.parse(JSON.stringify(FACTORY_DEMO_TEMPLATE));
}

async function saveDemoTemplateToDb(template) {
  await query(
    `INSERT INTO settings (setting_key, setting_value, setting_group, description)
     VALUES (?, ?, 'general', 'Editable demo template for homepage reviews')
     ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
    [DEMO_TEMPLATE_SETTINGS_KEY, JSON.stringify(template)]
  );
}

/**
 * GET /api/v1/homepage-reviews/admin
 */
async function getAdminHomepageReviews(req, res, next) {
  try {
    const [section, reviews, demoTemplate] = await Promise.all([
      getSectionConfig(),
      query('SELECT * FROM homepage_reviews ORDER BY sort_order ASC, id ASC'),
      getDemoTemplate(),
    ]);

    const list = reviews || [];
    const demoCount = list.filter((r) => Boolean(r.is_demo)).length;

    res.json({
      success: true,
      data: {
        section,
        reviews: list,
        demo_template: demoTemplate,
        demo_count: demoCount,
      },
    });
  } catch (error) {
    next(error);
  }
}

/**
 * PUT /api/v1/homepage-reviews/admin/demo-template
 */
async function updateDemoTemplate(req, res, next) {
  try {
    const cleaned = sanitizeDemoTemplate(req.body);
    await saveDemoTemplateToDb(cleaned);
    res.json({
      success: true,
      message: 'Demo template saved.',
      data: { demo_template: cleaned },
    });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/v1/homepage-reviews/admin/demo/load
 * Loads the saved demo template into homepage_reviews (marked is_demo = 1).
 */
async function loadDemoReviews(req, res, next) {
  try {
    await ensureIsDemoColumn();
    const { replace_existing_demo = true, apply_section = true } = req.body || {};
    const template = await getDemoTemplate();

    if (replace_existing_demo) {
      await query('DELETE FROM homepage_reviews WHERE is_demo = 1');
    }

    const [{ maxSort }] = await query(
      'SELECT COALESCE(MAX(sort_order), 0) AS maxSort FROM homepage_reviews'
    );
    let nextSort = Number(maxSort || 0) + 1;

    for (const rev of template.reviews) {
      await query(
        `INSERT INTO homepage_reviews (author_name, author_role, avatar_url, quote, rating, sort_order, is_active, is_demo)
         VALUES (?, ?, ?, ?, ?, ?, 1, 1)`,
        [
          rev.author_name,
          rev.author_role || null,
          rev.avatar_url || null,
          rev.quote,
          rev.rating || 5,
          nextSort++,
        ]
      );
    }

    if (apply_section && template.section) {
      await query(
        `INSERT INTO settings (setting_key, setting_value, setting_group, description)
         VALUES (?, ?, 'general', 'Homepage testimonials section title, subtitle, and visibility')
         ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
        [SECTION_SETTINGS_KEY, JSON.stringify(template.section)]
      );
    }

    await bustCaches();

    res.json({
      success: true,
      message: `Loaded ${template.reviews.length} demo review(s) onto the homepage.`,
      data: {
        loaded_count: template.reviews.length,
        demo_template: template,
      },
    });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/v1/homepage-reviews/admin/demo/reset
 * Resets demo rows (only is_demo = 1; real reviews are never deleted).
 * - restore_factory: resets the saved demo template back to factory defaults
 * - auto_load: automatically reloads fresh demo rows after clearing
 */
async function resetDemoReviews(req, res, next) {
  try {
    await ensureIsDemoColumn();
    const { restore_factory = true, auto_load = true } = req.body || {};

    await query('DELETE FROM homepage_reviews WHERE is_demo = 1');

    let template;
    if (restore_factory) {
      template = JSON.parse(JSON.stringify(FACTORY_DEMO_TEMPLATE));
      await saveDemoTemplateToDb(template);
    } else {
      template = await getDemoTemplate();
    }

    let loadedCount = 0;
    if (auto_load) {
      const [{ maxSort }] = await query(
        'SELECT COALESCE(MAX(sort_order), 0) AS maxSort FROM homepage_reviews'
      );
      let nextSort = Number(maxSort || 0) + 1;

      for (const rev of template.reviews) {
        await query(
          `INSERT INTO homepage_reviews (author_name, author_role, avatar_url, quote, rating, sort_order, is_active, is_demo)
           VALUES (?, ?, ?, ?, ?, ?, 1, 1)`,
          [
            rev.author_name,
            rev.author_role || null,
            rev.avatar_url || null,
            rev.quote,
            rev.rating || 5,
            nextSort++,
          ]
        );
        loadedCount += 1;
      }

      await query(
        `INSERT INTO settings (setting_key, setting_value, setting_group, description)
         VALUES (?, ?, 'general', 'Homepage testimonials section title, subtitle, and visibility')
         ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
        [SECTION_SETTINGS_KEY, JSON.stringify(template.section)]
      );
    }

    await bustCaches();

    res.json({
      success: true,
      message: auto_load
        ? `Demo reset & auto-loaded ${loadedCount} fresh demo review(s).`
        : 'Demo reviews cleared (real reviews untouched).',
      data: {
        loaded_count: loadedCount,
        restored_factory: Boolean(restore_factory),
        demo_template: template,
      },
    });
  } catch (error) {
    next(error);
  }
}

/**
 * PUT /api/v1/homepage-reviews/admin/section
 */
async function updateSectionConfig(req, res, next) {
  try {
    const body = req.body || {};
    const current = await getSectionConfig();

    const updated = {
      enabled:
        body.enabled !== undefined
          ? Boolean(body.enabled === true || body.enabled === 1 || body.enabled === '1' || body.enabled === 'true')
          : current.enabled,
      subtitle:
        body.subtitle !== undefined ? String(body.subtitle).trim().slice(0, 120) : current.subtitle,
      title:
        body.title !== undefined ? String(body.title).trim().slice(0, 180) : current.title,
    };

    if (!updated.title) {
      return res.status(400).json({ success: false, message: 'Section title is required.' });
    }

    await query(
      `INSERT INTO settings (setting_key, setting_value, setting_group, description)
       VALUES (?, ?, 'general', 'Homepage testimonials section title, subtitle, and visibility')
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
      [SECTION_SETTINGS_KEY, JSON.stringify(updated)]
    );

    await bustCaches();

    res.json({
      success: true,
      message: 'Section heading settings saved.',
      data: { section: updated },
    });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/v1/homepage-reviews/admin/upload-avatar
 */
async function uploadAvatar(req, res, next) {
  try {
    const file = req.file;
    if (!file) {
      return res.status(400).json({ success: false, message: 'Avatar image file is required.' });
    }

    const rawExt = path.extname(file.originalname || 'avatar.jpg') || '.jpg';
    const key = `homepage-reviews/avatar-${uuidv4().slice(0, 10)}${rawExt}`;

    let finalBuffer = file.buffer;
    let finalKey = key;
    let finalContentType = file.mimetype || 'image/jpeg';

    if (isCompressibleImage(file.originalname, file.mimetype)) {
      const opt = await optimizeImage(key, file.buffer, file.mimetype, {
        quality: 82,
        effort: 4,
        maxWidth: 400,
        maxHeight: 400,
      });
      finalBuffer = opt.buffer;
      finalKey = opt.key;
      finalContentType = opt.contentType;
    }

    const avatarUrl = await StorageService.uploadToBunny(finalKey, finalBuffer, finalContentType, true);

    res.json({
      success: true,
      data: { avatar_url: avatarUrl },
    });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/v1/homepage-reviews/admin
 */
async function createReview(req, res, next) {
  try {
    const { author_name, author_role, avatar_url, quote, rating = 5, sort_order, is_active = 1 } = req.body || {};

    const cleanName = String(author_name || '').trim();
    const cleanQuote = String(quote || '').trim();

    if (!cleanName) {
      return res.status(400).json({ success: false, message: 'Reviewer name is required.' });
    }
    if (!cleanQuote) {
      return res.status(400).json({ success: false, message: 'Review quote text is required.' });
    }

    let orderVal = parseInt(sort_order, 10);
    if (!Number.isFinite(orderVal)) {
      const [{ maxSort }] = await query(
        'SELECT COALESCE(MAX(sort_order), 0) AS maxSort FROM homepage_reviews'
      );
      orderVal = Number(maxSort || 0) + 1;
    }

    const clampedRating = Math.min(5, Math.max(1, parseInt(rating, 10) || 5));
    const activeVal = is_active === false || is_active === 0 || is_active === '0' ? 0 : 1;

    const result = await query(
      `INSERT INTO homepage_reviews (author_name, author_role, avatar_url, quote, rating, sort_order, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        cleanName.slice(0, 150),
        author_role ? String(author_role).trim().slice(0, 150) : null,
        avatar_url ? String(avatar_url).trim().slice(0, 500) : null,
        cleanQuote,
        clampedRating,
        orderVal,
        activeVal,
      ]
    );

    const [created] = await query('SELECT * FROM homepage_reviews WHERE id = ?', [result.insertId]);
    await bustCaches();

    res.status(201).json({
      success: true,
      message: 'Review added successfully.',
      data: { review: created },
    });
  } catch (error) {
    next(error);
  }
}

/**
 * PUT /api/v1/homepage-reviews/admin/reorder
 */
async function reorderReviews(req, res, next) {
  try {
    const { items } = req.body || {};
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: 'items array is required.' });
    }

    for (const item of items) {
      if (!item || item.id === undefined) continue;
      await query('UPDATE homepage_reviews SET sort_order = ? WHERE id = ?', [
        parseInt(item.sort_order, 10) || 0,
        parseInt(item.id, 10),
      ]);
    }

    await bustCaches();
    res.json({ success: true, message: 'Review order updated.' });
  } catch (error) {
    next(error);
  }
}

/**
 * PUT /api/v1/homepage-reviews/admin/:id
 */
async function updateReview(req, res, next) {
  try {
    const { id } = req.params;
    const [existing] = await query('SELECT * FROM homepage_reviews WHERE id = ?', [id]);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Review not found.' });
    }

    const body = req.body || {};
    const updates = [];
    const params = [];

    if (body.author_name !== undefined) {
      const val = String(body.author_name || '').trim();
      if (!val) return res.status(400).json({ success: false, message: 'Reviewer name is required.' });
      updates.push('author_name = ?');
      params.push(val.slice(0, 150));
    }
    if (body.author_role !== undefined) {
      const val = body.author_role ? String(body.author_role).trim().slice(0, 150) : null;
      updates.push('author_role = ?');
      params.push(val || null);
    }
    if (body.avatar_url !== undefined) {
      const val = body.avatar_url ? String(body.avatar_url).trim().slice(0, 500) : null;
      updates.push('avatar_url = ?');
      params.push(val || null);
    }
    if (body.quote !== undefined) {
      const val = String(body.quote || '').trim();
      if (!val) return res.status(400).json({ success: false, message: 'Review quote text is required.' });
      updates.push('quote = ?');
      params.push(val);
    }
    if (body.rating !== undefined) {
      updates.push('rating = ?');
      params.push(Math.min(5, Math.max(1, parseInt(body.rating, 10) || 5)));
    }
    if (body.sort_order !== undefined) {
      updates.push('sort_order = ?');
      params.push(parseInt(body.sort_order, 10) || 0);
    }
    if (body.is_active !== undefined) {
      const activeVal =
        body.is_active === true ||
        body.is_active === 1 ||
        body.is_active === '1' ||
        body.is_active === 'true'
          ? 1
          : 0;
      updates.push('is_active = ?');
      params.push(activeVal);
    }

    if (updates.length === 0) {
      return res.json({ success: true, message: 'No changes provided.', data: { review: existing } });
    }

    params.push(id);
    await query(`UPDATE homepage_reviews SET ${updates.join(', ')} WHERE id = ?`, params);

    const [updated] = await query('SELECT * FROM homepage_reviews WHERE id = ?', [id]);
    await bustCaches();

    res.json({
      success: true,
      message: 'Review updated successfully.',
      data: { review: updated },
    });
  } catch (error) {
    next(error);
  }
}

/**
 * DELETE /api/v1/homepage-reviews/admin/:id
 */
async function deleteReview(req, res, next) {
  try {
    const { id } = req.params;
    const [existing] = await query('SELECT id FROM homepage_reviews WHERE id = ?', [id]);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Review not found.' });
    }

    await query('DELETE FROM homepage_reviews WHERE id = ?', [id]);
    await bustCaches();

    res.json({ success: true, message: 'Review deleted.' });
  } catch (error) {
    next(error);
  }
}

module.exports = {
  getPublicHomepageReviews,
  getAdminHomepageReviews,
  updateSectionConfig,
  updateDemoTemplate,
  loadDemoReviews,
  resetDemoReviews,
  uploadAvatar,
  createReview,
  reorderReviews,
  updateReview,
  deleteReview,
  invalidateCache,
};
