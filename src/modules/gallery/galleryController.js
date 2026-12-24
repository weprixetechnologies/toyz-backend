const path = require('path');
const sharp = require('sharp');
const { v4: uuidv4 } = require('uuid');
const { query } = require('../../config/db');
const redisClient = require('../../config/redis');
const StorageService = require('../../utils/bunnyUpload');
const { optimizeImage, isCompressibleImage } = require('../../utils/imageOptimizer');

const GALLERY_CACHE_PREFIX = 'gallery:';
const GALLERY_CACHE_TTL = 3600; // 1 hour

function slugifyFilename(name = '') {
  return String(name)
    .toLowerCase()
    .trim()
    .replace(/\.[^/.]+$/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100);
}

function humanizeFilename(name = '') {
  const base = String(name)
    .replace(/\.[^/.]+$/, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!base) return '';
  return base.charAt(0).toUpperCase() + base.slice(1);
}

function getCacheKey(category = '') {
  const cat = String(category || '').trim().toLowerCase();
  return cat ? `${GALLERY_CACHE_PREFIX}public:cat:${cat}` : `${GALLERY_CACHE_PREFIX}public:all`;
}

async function invalidateGalleryCache() {
  try {
    if (redisClient && redisClient.status === 'ready') {
      const keys = await redisClient.keys(`${GALLERY_CACHE_PREFIX}*`);
      if (keys && keys.length > 0) {
        await redisClient.del(...keys);
        console.log(`[Cache] Invalidated ${keys.length} gallery cache key(s)`);
      }
    }
  } catch (err) {
    console.warn('[Cache] Failed to invalidate gallery cache:', err.message);
  }
}

async function triggerFrontendRevalidation() {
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
      )}&tag=gallery&path=${encodeURIComponent('/gallery')}`;
      fetch(url, { method: 'POST' }).catch(() => {});
    } catch (_) {}
  }
}

async function bustCaches() {
  await invalidateGalleryCache();
  triggerFrontendRevalidation();
}

/**
 * GET /api/v1/gallery (Public, Redis-cached)
 */
async function listPublicGallery(req, res, next) {
  try {
    const category = String(req.query.category || '').trim();
    const cacheKey = getCacheKey(category);

    try {
      if (redisClient && redisClient.status === 'ready') {
        const cached = await redisClient.get(cacheKey);
        if (cached) {
          const parsed = JSON.parse(cached);
          parsed.meta = { cached: true };
          res.set('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=86400');
          return res.json(parsed);
        }
      }
    } catch (_) {}

    let sql = `
      SELECT id, image_url, title, alt_text, caption, description, category, tags,
             seo_filename, link_url, width, height, mime_type, sort_order, updated_at
      FROM gallery_images
      WHERE is_active = 1
    `;
    const params = [];
    if (category && category !== 'all') {
      sql += ' AND LOWER(category) = LOWER(?)';
      params.push(category);
    }
    sql += ' ORDER BY sort_order ASC, id DESC';

    const images = await query(sql, params);
    const catRows = await query(
      `SELECT DISTINCT category FROM gallery_images
       WHERE is_active = 1 AND category IS NOT NULL AND TRIM(category) != ''
       ORDER BY category ASC`
    );
    const categories = (catRows || []).map((r) => r.category);

    const payload = {
      success: true,
      meta: { cached: false },
      data: {
        images: images || [],
        categories,
        total: (images || []).length,
      },
    };

    try {
      if (redisClient && redisClient.status === 'ready') {
        await redisClient.setex(cacheKey, GALLERY_CACHE_TTL, JSON.stringify(payload));
      }
    } catch (_) {}

    res.set('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=86400');
    res.json(payload);
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/v1/gallery/admin (All images + stats for admin panel)
 */
async function listAdminGallery(req, res, next) {
  try {
    const images = await query(
      `SELECT * FROM gallery_images ORDER BY sort_order ASC, id DESC`
    );
    const rows = images || [];

    const categorySet = new Set();
    let activeCount = 0;
    let missingSeoCount = 0;
    let totalOriginalBytes = 0;
    let totalCompressedBytes = 0;

    for (const img of rows) {
      if (img.category && img.category.trim()) categorySet.add(img.category.trim());
      if (img.is_active) activeCount += 1;
      if (!img.alt_text || !img.alt_text.trim() || !img.title || !img.title.trim()) {
        missingSeoCount += 1;
      }
      if (img.original_size) totalOriginalBytes += Number(img.original_size);
      if (img.file_size) totalCompressedBytes += Number(img.file_size);
    }

    const savingsPercent =
      totalOriginalBytes > 0
        ? Math.round(((totalOriginalBytes - totalCompressedBytes) / totalOriginalBytes) * 100)
        : 0;

    res.json({
      success: true,
      data: {
        images: rows,
        categories: Array.from(categorySet).sort((a, b) => a.localeCompare(b)),
        stats: {
          total: rows.length,
          active: activeCount,
          hidden: rows.length - activeCount,
          missing_seo: missingSeoCount,
          total_original_bytes: totalOriginalBytes,
          total_compressed_bytes: totalCompressedBytes,
          savings_percent: savingsPercent,
        },
      },
    });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/v1/gallery/admin/upload (Multiple images at once, AVIF compressed via sharp)
 */
async function uploadGalleryImages(req, res, next) {
  try {
    const files = Array.isArray(req.files) ? req.files : [];
    if (files.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Please attach one or more image files under field name "images".',
      });
    }

    const defaultCategory = String(req.body?.category || '').trim() || null;

    const [{ maxSort }] = await query(
      'SELECT COALESCE(MAX(sort_order), 0) AS maxSort FROM gallery_images'
    );
    let nextSort = Number(maxSort || 0) + 1;

    const uploaded = [];
    const errors = [];

    for (const file of files) {
      try {
        const origName = file.originalname || 'gallery-image.jpg';
        const seoSlug = slugifyFilename(origName) || 'gallery-image';
        const uniqueSuffix = uuidv4().slice(0, 8);
        const rawExt = path.extname(origName) || '.jpg';
        const sourceKey = `gallery/${seoSlug}-${uniqueSuffix}${rawExt}`;

        let finalBuffer = file.buffer;
        let finalKey = sourceKey;
        let finalContentType = file.mimetype || 'application/octet-stream';
        let originalSize = file.buffer.length;
        let compressedSize = file.buffer.length;
        let savingsPercent = 0;

        if (isCompressibleImage(origName, file.mimetype)) {
          const opt = await optimizeImage(sourceKey, file.buffer, file.mimetype, {
            quality: 82,
            effort: 4,
            chromaSubsampling: '4:4:4',
            maxWidth: 2400,
            maxHeight: 2400,
          });
          finalBuffer = opt.buffer;
          finalKey = opt.key;
          finalContentType = opt.contentType;
          originalSize = opt.originalSize || originalSize;
          compressedSize = opt.compressedSize || finalBuffer.length;
          savingsPercent = opt.savingsPercent || 0;
        }

        // Extract intrinsic width & height for zero-CLS Masonry rendering
        let width = null;
        let height = null;
        try {
          const meta = await sharp(finalBuffer).metadata();
          if (meta && meta.width && meta.height) {
            width = meta.width;
            height = meta.height;
          }
        } catch (_) {}

        const imageUrl = await StorageService.uploadToBunny(
          finalKey,
          finalBuffer,
          finalContentType,
          true
        );

        const defaultTitle = humanizeFilename(origName) || null;
        const result = await query(
          `INSERT INTO gallery_images
            (image_url, storage_key, title, alt_text, category, seo_filename,
             width, height, file_size, original_size, mime_type, sort_order, is_active)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
          [
            imageUrl,
            finalKey,
            defaultTitle,
            defaultTitle,
            defaultCategory,
            seoSlug,
            width,
            height,
            compressedSize,
            originalSize,
            finalContentType,
            nextSort++,
          ]
        );

        uploaded.push({
          id: result.insertId,
          image_url: imageUrl,
          storage_key: finalKey,
          title: defaultTitle,
          alt_text: defaultTitle,
          caption: null,
          description: null,
          category: defaultCategory,
          tags: null,
          seo_filename: seoSlug,
          link_url: null,
          width,
          height,
          file_size: compressedSize,
          original_size: originalSize,
          savings_percent: savingsPercent,
          mime_type: finalContentType,
          sort_order: nextSort - 1,
          is_active: 1,
        });
      } catch (fileErr) {
        errors.push({
          filename: file.originalname,
          error: fileErr.message || 'Upload failed',
        });
      }
    }

    if (uploaded.length > 0) {
      await bustCaches();
    }

    res.status(uploaded.length > 0 ? 201 : 500).json({
      success: uploaded.length > 0,
      message:
        errors.length === 0
          ? `Uploaded & AVIF-compressed ${uploaded.length} image(s) successfully.`
          : `Uploaded ${uploaded.length} image(s); ${errors.length} failed.`,
      data: {
        images: uploaded,
        errors,
      },
    });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/v1/gallery/admin (Add image by URL)
 */
async function createGalleryImage(req, res, next) {
  try {
    const {
      image_url,
      title,
      alt_text,
      caption,
      description,
      category,
      tags,
      seo_filename,
      link_url,
      width,
      height,
      sort_order = 0,
      is_active = 1,
    } = req.body || {};

    if (!image_url || !String(image_url).trim()) {
      return res.status(400).json({ success: false, message: 'image_url is required.' });
    }

    const result = await query(
      `INSERT INTO gallery_images
        (image_url, title, alt_text, caption, description, category, tags, seo_filename,
         link_url, width, height, sort_order, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        String(image_url).trim(),
        title ? String(title).trim() : null,
        alt_text ? String(alt_text).trim() : null,
        caption ? String(caption).trim() : null,
        description ? String(description).trim() : null,
        category ? String(category).trim() : null,
        tags ? String(tags).trim() : null,
        seo_filename ? slugifyFilename(seo_filename) : null,
        link_url ? String(link_url).trim() : null,
        width ? parseInt(width, 10) : null,
        height ? parseInt(height, 10) : null,
        parseInt(sort_order, 10) || 0,
        is_active === false || is_active === 0 || is_active === '0' ? 0 : 1,
      ]
    );

    const [created] = await query('SELECT * FROM gallery_images WHERE id = ?', [result.insertId]);
    await bustCaches();

    res.status(201).json({
      success: true,
      message: 'Gallery image added successfully.',
      data: { image: created },
    });
  } catch (error) {
    next(error);
  }
}

/**
 * PUT /api/v1/gallery/admin/reorder
 */
async function reorderGalleryImages(req, res, next) {
  try {
    const { items } = req.body || {}; // [{ id, sort_order }]
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: 'items array is required.' });
    }

    for (const item of items) {
      if (!item || item.id === undefined) continue;
      await query('UPDATE gallery_images SET sort_order = ? WHERE id = ?', [
        parseInt(item.sort_order, 10) || 0,
        parseInt(item.id, 10),
      ]);
    }

    await bustCaches();
    res.json({ success: true, message: 'Gallery order updated successfully.' });
  } catch (error) {
    next(error);
  }
}

/**
 * PUT /api/v1/gallery/admin/:id (Update SEO metadata & visibility for one image)
 */
async function updateGalleryImage(req, res, next) {
  try {
    const { id } = req.params;
    const [existing] = await query('SELECT * FROM gallery_images WHERE id = ?', [id]);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Gallery image not found.' });
    }

    const body = req.body || {};
    const updates = [];
    const params = [];

    const textFields = [
      'title',
      'alt_text',
      'caption',
      'description',
      'category',
      'tags',
      'link_url',
    ];
    for (const field of textFields) {
      if (body[field] !== undefined) {
        const val = body[field] === null ? null : String(body[field]).trim();
        updates.push(`${field} = ?`);
        params.push(val === '' ? null : val);
      }
    }

    if (body.seo_filename !== undefined) {
      const slug = body.seo_filename ? slugifyFilename(body.seo_filename) : null;
      updates.push('seo_filename = ?');
      params.push(slug || null);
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
      return res.json({ success: true, message: 'No changes provided.', data: { image: existing } });
    }

    params.push(id);
    await query(`UPDATE gallery_images SET ${updates.join(', ')} WHERE id = ?`, params);

    const [updated] = await query('SELECT * FROM gallery_images WHERE id = ?', [id]);
    await bustCaches();

    res.json({
      success: true,
      message: 'Gallery image SEO details saved.',
      data: { image: updated },
    });
  } catch (error) {
    next(error);
  }
}

/**
 * DELETE /api/v1/gallery/admin/:id
 */
async function deleteGalleryImage(req, res, next) {
  try {
    const { id } = req.params;
    const [existing] = await query('SELECT id FROM gallery_images WHERE id = ?', [id]);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Gallery image not found.' });
    }

    await query('DELETE FROM gallery_images WHERE id = ?', [id]);
    await bustCaches();

    res.json({ success: true, message: 'Gallery image deleted.' });
  } catch (error) {
    next(error);
  }
}

module.exports = {
  listPublicGallery,
  listAdminGallery,
  uploadGalleryImages,
  createGalleryImage,
  reorderGalleryImages,
  updateGalleryImage,
  deleteGalleryImage,
  invalidateGalleryCache,
};
