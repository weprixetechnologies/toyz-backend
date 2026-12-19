const { query } = require('../../config/db');
const { revalidateAndWarmProductCache } = require('../products/productsController');
const eventBus = require('../../events/bus');

const SETTINGS_KEY = 'inventory_webhook_config';
const REDIS_KEY = 'settings:inventory_webhook';
const CACHE_TTL = 86400; // 24 hours

const DEFAULT_WEBHOOK_CONFIG = {
  sku_param: 'sku',
  product_name_param: 'product_name',
  inventory_param: 'inventory'
};

const PARAM_NAME_REGEX = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

function validateParamName(value, fieldLabel) {
  if (typeof value !== 'string') {
    return `${fieldLabel} must be a string.`;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return `${fieldLabel} is required.`;
  }
  if (trimmed.length > 64) {
    return `${fieldLabel} must be 64 characters or fewer.`;
  }
  if (!PARAM_NAME_REGEX.test(trimmed)) {
    return `${fieldLabel} may only contain letters, numbers, underscores, hyphens, and dot-separated segments.`;
  }
  const segments = trimmed.split('.');
  if (segments.some((seg) => FORBIDDEN_SEGMENTS.has(seg))) {
    return `${fieldLabel} contains a reserved segment name.`;
  }
  return null;
}

function getValueByPath(obj, path) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { found: false, value: undefined };
  }

  // Prefer an exact own property match first (handles literal keys containing dots)
  if (Object.prototype.hasOwnProperty.call(obj, path)) {
    return { found: true, value: obj[path] };
  }

  const segments = path.split('.');
  let current = obj;
  for (const segment of segments) {
    if (
      FORBIDDEN_SEGMENTS.has(segment) ||
      current === null ||
      typeof current !== 'object' ||
      !Object.prototype.hasOwnProperty.call(current, segment)
    ) {
      return { found: false, value: undefined };
    }
    current = current[segment];
  }
  return { found: true, value: current };
}

function parseInventoryQty(raw) {
  if (raw === null || raw === undefined || typeof raw === 'boolean') {
    return { valid: false, value: null };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '' || !/^\d+$/.test(trimmed)) {
      return { valid: false, value: null };
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      return { valid: false, value: null };
    }
    return { valid: true, value: parsed };
  }
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) {
    return { valid: true, value: raw };
  }
  return { valid: false, value: null };
}

async function getWebhookConfig() {
  try {
    const redisClient = require('../../config/redis');
    if (redisClient && redisClient.status === 'ready') {
      const cached = await redisClient.get(REDIS_KEY);
      if (cached) {
        const parsed = JSON.parse(cached);
        return { ...DEFAULT_WEBHOOK_CONFIG, ...parsed };
      }
    }
  } catch (err) {
    console.warn('[Redis] Inventory webhook config cache read error:', err.message);
  }

  try {
    const rows = await query(
      'SELECT setting_value FROM settings WHERE setting_key = ? LIMIT 1',
      [SETTINGS_KEY]
    );
    let config = { ...DEFAULT_WEBHOOK_CONFIG };
    if (rows && rows.length > 0 && rows[0].setting_value) {
      try {
        const parsed = JSON.parse(rows[0].setting_value);
        config = {
          sku_param: String(parsed.sku_param || DEFAULT_WEBHOOK_CONFIG.sku_param).trim(),
          product_name_param: String(parsed.product_name_param || DEFAULT_WEBHOOK_CONFIG.product_name_param).trim(),
          inventory_param: String(parsed.inventory_param || DEFAULT_WEBHOOK_CONFIG.inventory_param).trim()
        };
      } catch (e) {
        console.error('Failed to parse inventory_webhook_config JSON:', e.message);
      }
    }

    try {
      const redisClient = require('../../config/redis');
      if (redisClient && redisClient.status === 'ready') {
        await redisClient.setex(REDIS_KEY, CACHE_TTL, JSON.stringify(config));
      }
    } catch (_) {}

    return config;
  } catch (err) {
    console.error('[getWebhookConfig] Database read error:', err.message);
    return { ...DEFAULT_WEBHOOK_CONFIG };
  }
}

async function getInventoryWebhookConfig(req, res, next) {
  try {
    const config = await getWebhookConfig();
    res.json({
      success: true,
      data: {
        ...config,
        defaults: DEFAULT_WEBHOOK_CONFIG
      }
    });
  } catch (error) {
    next(error);
  }
}

async function updateInventoryWebhookConfig(req, res, next) {
  try {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({
        success: false,
        message: 'Valid configuration object is required.'
      });
    }

    const skuErr = validateParamName(body.sku_param, 'SKU parameter name');
    if (skuErr) return res.status(400).json({ success: false, message: skuErr });

    const nameErr = validateParamName(body.product_name_param, 'Product Name parameter name');
    if (nameErr) return res.status(400).json({ success: false, message: nameErr });

    const invErr = validateParamName(body.inventory_param, 'Inventory parameter name');
    if (invErr) return res.status(400).json({ success: false, message: invErr });

    const updated = {
      sku_param: body.sku_param.trim(),
      product_name_param: body.product_name_param.trim(),
      inventory_param: body.inventory_param.trim()
    };

    const uniqueNames = new Set([
      updated.sku_param,
      updated.product_name_param,
      updated.inventory_param
    ]);
    if (uniqueNames.size !== 3) {
      return res.status(400).json({
        success: false,
        message: 'All three parameter names must be distinct.'
      });
    }

    req.beforeState = await getWebhookConfig();

    const jsonStr = JSON.stringify(updated);
    await query(
      `INSERT INTO settings (setting_key, setting_value, setting_group, description)
       VALUES (?, ?, 'webhooks', 'Outward inventory webhook parameter name mapping')
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), setting_group = 'webhooks'`,
      [SETTINGS_KEY, jsonStr]
    );

    try {
      const redisClient = require('../../config/redis');
      if (redisClient && redisClient.status === 'ready') {
        await redisClient.setex(REDIS_KEY, CACHE_TTL, jsonStr);
      }
    } catch (redisErr) {
      console.warn('[Redis] Inventory webhook config cache update error:', redisErr.message);
    }

    res.json({
      success: true,
      message: 'Inventory webhook parameter names saved successfully.',
      data: {
        ...updated,
        defaults: DEFAULT_WEBHOOK_CONFIG
      }
    });
  } catch (error) {
    next(error);
  }
}

async function getInventoryWebhookLogs(req, res, next) {
  try {
    const rawLimit = parseInt(req.query.limit, 10);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 100) : 20;

    const logs = await query(
      `SELECT l.id, l.product_id, l.variant_id, l.qty, l.qty_before, l.qty_after, l.note, l.created_at,
              COALESCE(v.sku, p.sku) AS sku,
              p.name AS product_name
       FROM inventory_log l
       JOIN products p ON p.id = l.product_id
       LEFT JOIN product_variants v ON v.id = l.variant_id
       WHERE l.ref_type = 'webhook'
       ORDER BY l.id DESC
       LIMIT ?`,
      [limit]
    );

    res.json({
      success: true,
      data: { logs }
    });
  } catch (error) {
    next(error);
  }
}

async function handleInventoryWebhook(req, res, next) {
  try {
    const payload = req.body;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return res.status(400).json({
        success: false,
        updated: false,
        message: 'Request body must be a JSON object.'
      });
    }

    const config = await getWebhookConfig();

    const skuEntry = getValueByPath(payload, config.sku_param);
    const nameEntry = getValueByPath(payload, config.product_name_param);
    const invEntry = getValueByPath(payload, config.inventory_param);

    const sku = skuEntry.found && skuEntry.value !== null && skuEntry.value !== undefined
      ? String(skuEntry.value).trim()
      : '';

    if (!sku) {
      return res.status(400).json({
        success: false,
        updated: false,
        message: `Missing or empty SKU parameter '${config.sku_param}'.`
      });
    }

    if (!invEntry.found) {
      return res.status(400).json({
        success: false,
        updated: false,
        message: `Missing inventory parameter '${config.inventory_param}'.`
      });
    }

    const parsedQty = parseInventoryQty(invEntry.value);
    if (!parsedQty.valid) {
      return res.status(400).json({
        success: false,
        updated: false,
        message: `Invalid inventory value for parameter '${config.inventory_param}'. Expected a non-negative integer.`
      });
    }

    const postedProductName = nameEntry.found && nameEntry.value !== null && nameEntry.value !== undefined
      ? String(nameEntry.value).trim()
      : null;

    const newQty = parsedQty.value;

    // 1. Check simple/parent product SKU
    const productRows = await query(
      'SELECT id, name, sku, stock_qty FROM products WHERE sku = ? AND deleted_at IS NULL LIMIT 1',
      [sku]
    );

    let matchedType = null;
    let productId = null;
    let variantId = null;
    let productName = null;
    let qtyBefore = 0;

    if (productRows && productRows.length > 0) {
      const product = productRows[0];
      matchedType = 'product';
      productId = product.id;
      productName = product.name;
      qtyBefore = product.stock_qty;

      await query('UPDATE products SET stock_qty = ? WHERE id = ?', [newQty, productId]);
    } else {
      // 2. Fallback: check product_variants SKU
      const variantRows = await query(
        `SELECT v.id, v.product_id, v.sku, v.stock_qty, p.name AS product_name
         FROM product_variants v
         JOIN products p ON p.id = v.product_id
         WHERE v.sku = ? AND p.deleted_at IS NULL
         LIMIT 1`,
        [sku]
      );

      if (variantRows && variantRows.length > 0) {
        const variant = variantRows[0];
        matchedType = 'variant';
        productId = variant.product_id;
        variantId = variant.id;
        productName = variant.product_name;
        qtyBefore = variant.stock_qty;

        await query('UPDATE product_variants SET stock_qty = ? WHERE id = ?', [newQty, variantId]);
      }
    }

    if (!matchedType) {
      return res.status(404).json({
        success: false,
        updated: false,
        message: `SKU '${sku}' not found. No inventory updated.`,
        data: {
          sku,
          posted_product_name: postedProductName,
          matched: false
        }
      });
    }

    const noteParts = [`Inventory webhook update for SKU ${sku}`];
    if (postedProductName) {
      noteParts.push(`(posted name: ${postedProductName})`);
    }

    await query(
      `INSERT INTO inventory_log
        (product_id, variant_id, movement, qty, qty_before, qty_after, ref_type, note, performed_by)
       VALUES (?, ?, 'adjustment', ?, ?, ?, 'webhook', ?, NULL)`,
      [
        productId,
        variantId,
        Math.abs(newQty - qtyBefore),
        qtyBefore,
        newQty,
        noteParts.join(' ')
      ]
    );

    eventBus.emit('inventory.adjusted', {
      product_id: productId,
      variant_id: variantId,
      qty_after: newQty,
      movement: 'adjustment'
    });

    await revalidateAndWarmProductCache();

    res.json({
      success: true,
      updated: true,
      message: 'Inventory updated successfully.',
      data: {
        matched: true,
        matched_type: matchedType,
        product_id: productId,
        variant_id: variantId,
        sku,
        product_name: productName,
        posted_product_name: postedProductName,
        inventory_before: qtyBefore,
        inventory_after: newQty
      }
    });
  } catch (error) {
    next(error);
  }
}

module.exports = {
  DEFAULT_WEBHOOK_CONFIG,
  getWebhookConfig,
  getInventoryWebhookConfig,
  updateInventoryWebhookConfig,
  getInventoryWebhookLogs,
  handleInventoryWebhook
};
