const crypto = require('crypto');
const { query } = require('../../config/db');
const { revalidateAndWarmProductCache } = require('../products/productsController');
const eventBus = require('../../events/bus');

const SETTINGS_KEY = 'inventory_webhook_config';
const REDIS_KEY = 'settings:inventory_webhook';
const CACHE_TTL = 86400; // 24 hours

const VALID_MODES = new Set(['ignore', 'match', 'update']);
const VALID_BUSY_ACTIONS = new Set(['alter', 'view']);
const PRICE_FIELD_KEYS = new Set(['base_price', 'sale_price', 'cost_price']);
const PARAM_NAME_REGEX = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

const DEFAULT_ITEMS_PARAM = 'items';
const MAX_BATCH_SIZE = 500;
const BUSY_COMPANY = 'Provoke Play Tech';
const BUSY_FY = 'FY 2026-27';
const BUSY_ROUTE_PATH = '/api/v1/webhooks/busy/provoke-play-tech/fy-2026-27/inventory';

/**
 * Single source of truth for every product/variant field supported by the webhook.
 */
const FIELD_DEFINITIONS = [
  // Identification
  {
    key: 'sku',
    group: 'Identification',
    label: 'SKU / Item Alias',
    description: 'Primary lookup key used to find or upsert the product or variant.',
    defaultParam: 'sku',
    defaultMode: 'match',
    lockedMode: 'match',
    type: 'string',
    nullable: false,
    column: 'sku',
    variantColumn: 'sku',
    sample: 'RC-102',
    busyField: true,
  },
  {
    key: 'name',
    group: 'Identification',
    label: 'Product Name / Item Name',
    description: 'Product title on the products table.',
    defaultParam: 'product_name',
    defaultMode: 'match',
    type: 'string',
    nullable: false,
    maxLength: 255,
    column: 'name',
    variantColumn: null,
    sample: 'Sample car',
    busyField: true,
  },
  {
    key: 'batch_number',
    group: 'Identification',
    label: 'Batch Number',
    description: 'Batch number string (e.g. from BUSY inventory sync).',
    defaultParam: 'batch_number',
    defaultMode: 'ignore',
    type: 'string',
    nullable: true,
    maxLength: 100,
    column: 'batch_number',
    variantColumn: 'batch_number',
    sample: 'B-101',
    busyField: true,
  },
  {
    key: 'barcode',
    group: 'Identification',
    label: 'Barcode',
    description: 'Barcode / EAN / UPC identifier.',
    defaultParam: 'barcode',
    defaultMode: 'ignore',
    type: 'string',
    nullable: true,
    maxLength: 100,
    column: 'barcode',
    variantColumn: 'barcode',
    sample: '8901234567890',
  },

  // Pricing
  {
    key: 'base_price',
    group: 'Pricing',
    label: 'Base Price / MRP',
    description: 'Regular price / MRP (maps to price on variants). Zero/missing omitted on BUSY events.',
    defaultParam: 'mrp',
    defaultMode: 'ignore',
    type: 'decimal',
    min: 0,
    nullable: false,
    column: 'base_price',
    variantColumn: 'price',
    sample: 130,
    busyField: true,
  },
  {
    key: 'sale_price',
    group: 'Pricing',
    label: 'Sale Price',
    description: 'Discounted / sales price. Zero/missing omitted on BUSY events.',
    defaultParam: 'sale_price',
    defaultMode: 'ignore',
    type: 'decimal',
    min: 0,
    nullable: true,
    column: 'sale_price',
    variantColumn: 'sale_price',
    sample: 100,
    busyField: true,
  },
  {
    key: 'cost_price',
    group: 'Pricing',
    label: 'Cost Price',
    description: 'Internal cost price (nullable).',
    defaultParam: 'cost_price',
    defaultMode: 'ignore',
    type: 'decimal',
    min: 0,
    nullable: true,
    column: 'cost_price',
    variantColumn: 'cost_price',
    sample: 75,
  },

  // Inventory
  {
    key: 'stock_qty',
    group: 'Inventory',
    label: 'Inventory / Closing Stock',
    description: 'Available stock quantity (non-negative integer).',
    defaultParam: 'inventory',
    defaultMode: 'update',
    type: 'integer',
    min: 0,
    nullable: false,
    column: 'stock_qty',
    variantColumn: 'stock_qty',
    sample: 25,
    busyField: true,
  },
  {
    key: 'low_stock_threshold',
    group: 'Inventory',
    label: 'Low Stock Threshold',
    description: 'Quantity at or below which low-stock alerts trigger.',
    defaultParam: 'low_stock_threshold',
    defaultMode: 'ignore',
    type: 'integer',
    min: 0,
    nullable: false,
    column: 'low_stock_threshold',
    variantColumn: null,
    sample: 5,
  },
  {
    key: 'track_inventory',
    group: 'Inventory',
    label: 'Track Inventory',
    description: 'Enable or disable stock tracking (0/1 or true/false).',
    defaultParam: 'track_inventory',
    defaultMode: 'ignore',
    type: 'boolean',
    nullable: false,
    column: 'track_inventory',
    variantColumn: null,
    sample: true,
  },
  {
    key: 'allow_backorder',
    group: 'Inventory',
    label: 'Allow Backorder',
    description: 'Allow orders when out of stock (0/1 or true/false).',
    defaultParam: 'allow_backorder',
    defaultMode: 'ignore',
    type: 'boolean',
    nullable: false,
    column: 'allow_backorder',
    variantColumn: null,
    sample: false,
  },
  {
    key: 'auto_disable_oos',
    group: 'Inventory',
    label: 'Auto Disable Out-of-Stock',
    description: 'Automatically deactivate when stock reaches zero.',
    defaultParam: 'auto_disable_oos',
    defaultMode: 'ignore',
    type: 'boolean',
    nullable: false,
    column: 'auto_disable_oos',
    variantColumn: null,
    sample: true,
  },

  // Content & Catalog
  {
    key: 'short_desc',
    group: 'Content & Catalog',
    label: 'Short Description',
    description: 'Brief product summary.',
    defaultParam: 'short_desc',
    defaultMode: 'ignore',
    type: 'string',
    nullable: true,
    column: 'short_desc',
    variantColumn: null,
    sample: 'High-speed 4WD stunt car',
  },
  {
    key: 'description',
    group: 'Content & Catalog',
    label: 'Full Description',
    description: 'Detailed product description.',
    defaultParam: 'description',
    defaultMode: 'ignore',
    type: 'string',
    nullable: true,
    column: 'description',
    variantColumn: null,
    sample: 'Durable rechargeable RC car with LED lights.',
  },
  {
    key: 'category_id',
    group: 'Content & Catalog',
    label: 'Category ID',
    description: 'Numeric ID of an existing category (nullable).',
    defaultParam: 'category_id',
    defaultMode: 'ignore',
    type: 'integer',
    min: 1,
    nullable: true,
    column: 'category_id',
    variantColumn: null,
    sample: 1,
  },
  {
    key: 'brand_id',
    group: 'Content & Catalog',
    label: 'Brand ID',
    description: 'Numeric ID of an existing brand (nullable).',
    defaultParam: 'brand_id',
    defaultMode: 'ignore',
    type: 'integer',
    min: 1,
    nullable: true,
    column: 'brand_id',
    variantColumn: null,
    sample: 2,
  },

  // Tax & Dimensions
  {
    key: 'tax_class',
    group: 'Tax & Dimensions',
    label: 'Tax Class',
    description: 'Tax classification label (e.g. standard, reduced).',
    defaultParam: 'tax_class',
    defaultMode: 'ignore',
    type: 'string',
    nullable: false,
    maxLength: 80,
    column: 'tax_class',
    variantColumn: null,
    sample: 'standard',
  },
  {
    key: 'tax_rate',
    group: 'Tax & Dimensions',
    label: 'Tax Rate (%)',
    description: 'GST / tax percentage (e.g. 18).',
    defaultParam: 'tax_rate',
    defaultMode: 'ignore',
    type: 'decimal',
    min: 0,
    nullable: false,
    column: 'tax_rate',
    variantColumn: null,
    sample: 18,
  },
  {
    key: 'hsn_code',
    group: 'Tax & Dimensions',
    label: 'HSN Code',
    description: 'Harmonized System Nomenclature code (nullable).',
    defaultParam: 'hsn_code',
    defaultMode: 'ignore',
    type: 'string',
    nullable: true,
    maxLength: 20,
    column: 'hsn_code',
    variantColumn: null,
    sample: '9503',
  },
  {
    key: 'weight_grams',
    group: 'Tax & Dimensions',
    label: 'Weight (grams)',
    description: 'Shipping weight in grams (nullable).',
    defaultParam: 'weight_grams',
    defaultMode: 'ignore',
    type: 'integer',
    min: 0,
    nullable: true,
    column: 'weight_grams',
    variantColumn: 'weight_grams',
    sample: 450,
  },
  {
    key: 'length_cm',
    group: 'Tax & Dimensions',
    label: 'Length (cm)',
    description: 'Package length in centimeters (nullable).',
    defaultParam: 'length_cm',
    defaultMode: 'ignore',
    type: 'decimal',
    min: 0,
    nullable: true,
    column: 'length_cm',
    variantColumn: null,
    sample: 24.5,
  },
  {
    key: 'width_cm',
    group: 'Tax & Dimensions',
    label: 'Width (cm)',
    description: 'Package width in centimeters (nullable).',
    defaultParam: 'width_cm',
    defaultMode: 'ignore',
    type: 'decimal',
    min: 0,
    nullable: true,
    column: 'width_cm',
    variantColumn: null,
    sample: 15.0,
  },
  {
    key: 'height_cm',
    group: 'Tax & Dimensions',
    label: 'Height (cm)',
    description: 'Package height in centimeters (nullable).',
    defaultParam: 'height_cm',
    defaultMode: 'ignore',
    type: 'decimal',
    min: 0,
    nullable: true,
    column: 'height_cm',
    variantColumn: null,
    sample: 11.5,
  },

  // Status & Visibility
  {
    key: 'is_active',
    group: 'Status & Visibility',
    label: 'Active Status',
    description: 'Enable or disable product/variant (0/1 or true/false).',
    defaultParam: 'is_active',
    defaultMode: 'ignore',
    type: 'boolean',
    nullable: false,
    column: 'is_active',
    variantColumn: 'is_active',
    sample: true,
  },
  {
    key: 'is_featured',
    group: 'Status & Visibility',
    label: 'Featured',
    description: 'Show product in featured sections (0/1 or true/false).',
    defaultParam: 'is_featured',
    defaultMode: 'ignore',
    type: 'boolean',
    nullable: false,
    column: 'is_featured',
    variantColumn: null,
    sample: false,
  },
  {
    key: 'visible_to_resellers',
    group: 'Status & Visibility',
    label: 'Visible to Resellers',
    description: 'Allow reseller accounts to view this product.',
    defaultParam: 'visible_to_resellers',
    defaultMode: 'ignore',
    type: 'boolean',
    nullable: false,
    column: 'visible_to_resellers',
    variantColumn: null,
    sample: true,
  },
];

const BUSY_PRESET = {
  sku: { param: 'sku', mode: 'match' },
  stock_qty: { param: 'inventory', mode: 'update' },
  name: { param: 'product_name', mode: 'update' },
  sale_price: { param: 'sale_price', mode: 'update' },
  base_price: { param: 'mrp', mode: 'update' },
  batch_number: { param: 'batch_number', mode: 'update' },
};

function buildDefaultFields() {
  const fields = {};
  for (const def of FIELD_DEFINITIONS) {
    fields[def.key] = {
      param: def.defaultParam,
      mode: def.defaultMode,
    };
  }
  return fields;
}

const DEFAULT_WEBHOOK_CONFIG = {
  items_param: DEFAULT_ITEMS_PARAM,
  auth_enabled: false,
  auth_key_hash: null,
  auth_key_prefix: null,
  auth_key_created_at: null,
  fields: buildDefaultFields(),
};

function getPublicFieldSchema() {
  return FIELD_DEFINITIONS.map((def) => ({
    key: def.key,
    group: def.group,
    label: def.label,
    description: def.description,
    defaultParam: def.defaultParam,
    defaultMode: def.defaultMode,
    lockedMode: def.lockedMode || null,
    type: def.type,
    nullable: Boolean(def.nullable),
    supportsVariant: Boolean(def.variantColumn),
    busyField: Boolean(def.busyField),
    sample: def.sample,
  }));
}

let batchColumnReadyPromise = null;
async function ensureBatchNumberColumns() {
  if (!batchColumnReadyPromise) {
    batchColumnReadyPromise = (async () => {
      try {
        await query('ALTER TABLE products ADD COLUMN batch_number VARCHAR(100) NULL');
      } catch (_) {}
      try {
        await query('ALTER TABLE product_variants ADD COLUMN batch_number VARCHAR(100) NULL');
      } catch (_) {}
    })();
  }
  return batchColumnReadyPromise;
}

function hashAuthKey(rawKey) {
  return crypto.createHash('sha256').update(String(rawKey)).digest('hex');
}

function generateBearerKey() {
  const raw = crypto.randomBytes(32).toString('base64url');
  const key = `busy_${raw}`;
  const prefix = `${key.slice(0, 9)}••••${key.slice(-4)}`;
  return {
    key,
    hash: hashAuthKey(key),
    prefix,
    createdAt: new Date().toISOString(),
  };
}

function verifyBearerToken(req, config) {
  if (!config.auth_enabled || !config.auth_key_hash) {
    return { ok: true, checked: false };
  }

  const header = req.headers?.authorization || req.headers?.Authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(String(header).trim());
  if (!match || !match[1]) {
    return { ok: false, checked: true, message: 'Unauthorized: missing Bearer Authorization header.' };
  }

  const providedHash = Buffer.from(hashAuthKey(match[1].trim()), 'hex');
  const expectedHash = Buffer.from(String(config.auth_key_hash), 'hex');

  if (
    providedHash.length !== expectedHash.length ||
    !crypto.timingSafeEqual(providedHash, expectedHash)
  ) {
    return { ok: false, checked: true, message: 'Unauthorized: invalid Bearer token.' };
  }

  return { ok: true, checked: true };
}

function normalizeConfig(raw) {
  const fields = buildDefaultFields();
  let items_param = DEFAULT_ITEMS_PARAM;
  let auth_enabled = false;
  let auth_key_hash = null;
  let auth_key_prefix = null;
  let auth_key_created_at = null;

  if (!raw || typeof raw !== 'object') {
    return { items_param, auth_enabled, auth_key_hash, auth_key_prefix, auth_key_created_at, fields };
  }

  if (typeof raw.items_param === 'string' && raw.items_param.trim()) {
    items_param = raw.items_param.trim();
  }

  auth_enabled = Boolean(raw.auth_enabled);
  auth_key_hash = typeof raw.auth_key_hash === 'string' && raw.auth_key_hash ? raw.auth_key_hash : null;
  auth_key_prefix = typeof raw.auth_key_prefix === 'string' && raw.auth_key_prefix ? raw.auth_key_prefix : null;
  auth_key_created_at =
    typeof raw.auth_key_created_at === 'string' && raw.auth_key_created_at
      ? raw.auth_key_created_at
      : null;

  if (!auth_key_hash) {
    auth_enabled = false;
  }

  // Legacy format fallback
  if (!raw.fields && (raw.sku_param || raw.product_name_param || raw.inventory_param)) {
    if (typeof raw.sku_param === 'string' && raw.sku_param.trim()) {
      fields.sku.param = raw.sku_param.trim();
    }
    if (typeof raw.product_name_param === 'string' && raw.product_name_param.trim()) {
      fields.name.param = raw.product_name_param.trim();
    }
    if (typeof raw.inventory_param === 'string' && raw.inventory_param.trim()) {
      fields.stock_qty.param = raw.inventory_param.trim();
    }
  }

  if (raw.fields && typeof raw.fields === 'object') {
    for (const def of FIELD_DEFINITIONS) {
      const entry = raw.fields[def.key];
      if (!entry || typeof entry !== 'object') continue;
      const param =
        typeof entry.param === 'string' && entry.param.trim()
          ? entry.param.trim()
          : def.defaultParam;
      let mode =
        typeof entry.mode === 'string' && VALID_MODES.has(entry.mode)
          ? entry.mode
          : def.defaultMode;
      if (def.lockedMode) {
        mode = def.lockedMode;
      }
      fields[def.key] = { param, mode };
    }
  }

  return {
    items_param,
    auth_enabled,
    auth_key_hash,
    auth_key_prefix,
    auth_key_created_at,
    fields,
  };
}

function maskConfigForAudit(config) {
  return {
    items_param: config.items_param,
    auth_enabled: Boolean(config.auth_enabled),
    has_auth_key: Boolean(config.auth_key_hash),
    auth_key_prefix: config.auth_key_prefix || null,
    auth_key_created_at: config.auth_key_created_at || null,
    fields: config.fields,
  };
}

function formatConfigResponse(config) {
  return {
    items_param: config.items_param || DEFAULT_ITEMS_PARAM,
    fields: config.fields,
    auth: {
      enabled: Boolean(config.auth_enabled && config.auth_key_hash),
      configured: Boolean(config.auth_key_hash),
      key_prefix: config.auth_key_prefix || null,
      created_at: config.auth_key_created_at || null,
    },
    busy: {
      company: BUSY_COMPANY,
      financial_year: BUSY_FY,
      section: 'inventory',
      actions: ['alter', 'view'],
      route_path: BUSY_ROUTE_PATH,
      preset: BUSY_PRESET,
    },
    // Convenience aliases for callers reading top-level legacy keys
    sku_param: config.fields.sku.param,
    product_name_param: config.fields.name.param,
    inventory_param: config.fields.stock_qty.param,
    max_batch_size: MAX_BATCH_SIZE,
    schema: getPublicFieldSchema(),
    defaults: DEFAULT_WEBHOOK_CONFIG.fields,
  };
}

function validateParamName(value, fieldLabel) {
  if (typeof value !== 'string') {
    return `${fieldLabel} parameter name must be a string.`;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return `${fieldLabel} parameter name is required.`;
  }
  if (trimmed.length > 64) {
    return `${fieldLabel} parameter name must be 64 characters or fewer.`;
  }
  if (!PARAM_NAME_REGEX.test(trimmed)) {
    return `${fieldLabel} parameter name may only contain letters, numbers, underscores, hyphens, and dot-separated segments.`;
  }
  if (trimmed.split('.').some((seg) => FORBIDDEN_SEGMENTS.has(seg))) {
    return `${fieldLabel} parameter name contains a reserved segment name.`;
  }
  return null;
}

function getValueByPath(obj, path) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { found: false, value: undefined };
  }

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

function isZeroOrEmptyPrice(raw) {
  if (raw === null || raw === undefined || typeof raw === 'boolean') return true;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '') return true;
    const n = Number(trimmed);
    return Number.isFinite(n) && n === 0;
  }
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw === 0;
  }
  return false;
}

function parseFieldValue(def, raw) {
  if (raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '')) {
    if (def.nullable) {
      return { valid: true, value: null };
    }
    return { valid: false, error: `cannot be empty or null` };
  }

  if (def.type === 'string') {
    if (typeof raw === 'object') {
      return { valid: false, error: `must be a string` };
    }
    const str = String(raw).trim();
    if (!str && !def.nullable) {
      return { valid: false, error: `cannot be empty` };
    }
    if (def.maxLength && str.length > def.maxLength) {
      return { valid: false, error: `must be ${def.maxLength} characters or fewer` };
    }
    return { valid: true, value: str || null };
  }

  if (def.type === 'integer') {
    if (typeof raw === 'boolean' || typeof raw === 'object') {
      return { valid: false, error: `must be an integer` };
    }
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (!/^-?\d+$/.test(trimmed)) {
        return { valid: false, error: `must be an integer` };
      }
      const n = Number(trimmed);
      if (!Number.isSafeInteger(n)) {
        return { valid: false, error: `is out of integer range` };
      }
      if (def.min !== undefined && n < def.min) {
        return { valid: false, error: `must be >= ${def.min}` };
      }
      return { valid: true, value: n };
    }
    if (typeof raw === 'number' && Number.isSafeInteger(raw)) {
      if (def.min !== undefined && raw < def.min) {
        return { valid: false, error: `must be >= ${def.min}` };
      }
      return { valid: true, value: raw };
    }
    return { valid: false, error: `must be an integer` };
  }

  if (def.type === 'decimal') {
    if (typeof raw === 'boolean' || typeof raw === 'object') {
      return { valid: false, error: `must be a number` };
    }
    const n = typeof raw === 'string' ? Number(raw.trim()) : raw;
    if (typeof n !== 'number' || !Number.isFinite(n)) {
      return { valid: false, error: `must be a valid number` };
    }
    if (def.min !== undefined && n < def.min) {
      return { valid: false, error: `must be >= ${def.min}` };
    }
    return { valid: true, value: Math.round(n * 100) / 100 };
  }

  if (def.type === 'boolean') {
    if (typeof raw === 'boolean') return { valid: true, value: raw ? 1 : 0 };
    if (typeof raw === 'number') {
      if (raw === 1 || raw === 0) return { valid: true, value: raw };
      return { valid: false, error: `must be 0, 1, true, or false` };
    }
    if (typeof raw === 'string') {
      const lower = raw.trim().toLowerCase();
      if (lower === 'true' || lower === '1' || lower === 'yes') return { valid: true, value: 1 };
      if (lower === 'false' || lower === '0' || lower === 'no') return { valid: true, value: 0 };
    }
    return { valid: false, error: `must be a boolean (true/false or 1/0)` };
  }

  return { valid: false, error: `unsupported field type` };
}

function valuesEqual(def, dbValue, incomingValue) {
  if (dbValue === null || dbValue === undefined || dbValue === '') {
    return incomingValue === null || incomingValue === undefined || incomingValue === '';
  }
  if (incomingValue === null || incomingValue === undefined) {
    return false;
  }

  if (def.type === 'decimal') {
    return Math.abs(Number(dbValue) - Number(incomingValue)) < 0.005;
  }
  if (def.type === 'integer' || def.type === 'boolean') {
    return Number(dbValue) === Number(incomingValue);
  }
  return String(dbValue).trim().toLowerCase() === String(incomingValue).trim().toLowerCase();
}

function slugify(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 140);
}

async function saveWebhookConfig(config) {
  const jsonStr = JSON.stringify(config);
  await query(
    `INSERT INTO settings (setting_key, setting_value, setting_group, description)
     VALUES (?, ?, 'webhooks', 'Outward & BUSY product/inventory webhook configuration')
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
}

async function getWebhookConfig() {
  try {
    const redisClient = require('../../config/redis');
    if (redisClient && redisClient.status === 'ready') {
      const cached = await redisClient.get(REDIS_KEY);
      if (cached) {
        return normalizeConfig(JSON.parse(cached));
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
    let config = normalizeConfig(null);
    if (rows && rows.length > 0 && rows[0].setting_value) {
      try {
        config = normalizeConfig(JSON.parse(rows[0].setting_value));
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
    return normalizeConfig(null);
  }
}

async function getInventoryWebhookConfig(req, res, next) {
  try {
    const config = await getWebhookConfig();
    res.json({
      success: true,
      data: formatConfigResponse(config),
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
        message: 'Valid configuration object is required.',
      });
    }

    const incomingFields =
      body.fields && typeof body.fields === 'object' && !Array.isArray(body.fields)
        ? body.fields
        : {
            ...(body.sku_param !== undefined ? { sku: { param: body.sku_param, mode: 'match' } } : {}),
            ...(body.product_name_param !== undefined ? { name: { param: body.product_name_param, mode: 'match' } } : {}),
            ...(body.inventory_param !== undefined ? { stock_qty: { param: body.inventory_param, mode: 'update' } } : {}),
          };

    const current = await getWebhookConfig();
    const updatedFields = {};

    const itemsParamRaw =
      body.items_param !== undefined ? body.items_param : current.items_param;
    const itemsParamErr = validateParamName(itemsParamRaw, 'Batch Items Array');
    if (itemsParamErr) {
      return res.status(400).json({ success: false, message: itemsParamErr });
    }
    const updatedItemsParam = itemsParamRaw.trim();

    for (const def of FIELD_DEFINITIONS) {
      const rawEntry = incomingFields[def.key];
      const fallback = current.fields[def.key];

      const paramRaw =
        rawEntry && typeof rawEntry === 'object' && rawEntry.param !== undefined
          ? rawEntry.param
          : fallback.param;
      let mode =
        rawEntry && typeof rawEntry === 'object' && rawEntry.mode !== undefined
          ? rawEntry.mode
          : fallback.mode;

      if (!VALID_MODES.has(mode)) {
        return res.status(400).json({
          success: false,
          message: `Invalid mode '${mode}' for field '${def.label}'. Use 'ignore', 'match', or 'update'.`,
        });
      }

      if (def.lockedMode) {
        mode = def.lockedMode;
      }

      const paramErr = validateParamName(paramRaw, def.label);
      if (paramErr) {
        return res.status(400).json({ success: false, message: paramErr });
      }

      updatedFields[def.key] = {
        param: paramRaw.trim(),
        mode,
      };
    }

    const seenParams = new Map();
    for (const def of FIELD_DEFINITIONS) {
      const cfg = updatedFields[def.key];
      if (cfg.mode === 'ignore') continue;
      if (seenParams.has(cfg.param)) {
        const otherLabel = seenParams.get(cfg.param);
        return res.status(400).json({
          success: false,
          message: `Parameter name '${cfg.param}' is duplicated between '${otherLabel}' and '${def.label}'. Active fields must have unique parameter names.`,
        });
      }
      seenParams.set(cfg.param, def.label);
    }

    // Preserve existing auth settings verbatim
    const updated = {
      items_param: updatedItemsParam,
      auth_enabled: current.auth_enabled,
      auth_key_hash: current.auth_key_hash,
      auth_key_prefix: current.auth_key_prefix,
      auth_key_created_at: current.auth_key_created_at,
      fields: updatedFields,
    };
    req.beforeState = maskConfigForAudit(current);

    await saveWebhookConfig(updated);

    res.json({
      success: true,
      message: 'Webhook field configuration saved successfully.',
      data: formatConfigResponse(updated),
    });
  } catch (error) {
    next(error);
  }
}

function logSafeAuthActivity(req, action, authState) {
  eventBus.emit('activity.logged', {
    user_id: req.user?.id || null,
    user_role: req.user?.role || 'admin',
    user_name: req.user?.name || 'Admin',
    action,
    module: 'webhooks',
    target_id: SETTINGS_KEY,
    before_state: null,
    after_state: authState,
    ip_address: req.ip || req.connection?.remoteAddress,
    user_agent: req.headers?.['user-agent'],
  });
}

async function generateWebhookAuthKey(req, res, next) {
  try {
    const current = await getWebhookConfig();
    const generated = generateBearerKey();

    const updated = {
      ...current,
      auth_enabled: true,
      auth_key_hash: generated.hash,
      auth_key_prefix: generated.prefix,
      auth_key_created_at: generated.createdAt,
    };

    await saveWebhookConfig(updated);

    const safeAuth = {
      enabled: true,
      configured: true,
      key_prefix: generated.prefix,
      created_at: generated.createdAt,
    };
    logSafeAuthActivity(req, 'generate_webhook_auth_key', safeAuth);

    res.json({
      success: true,
      message: 'Bearer auth key generated and enabled. Copy it now — it will not be shown again.',
      data: {
        auth_key: generated.key,
        auth: safeAuth,
      },
    });
  } catch (error) {
    next(error);
  }
}

async function toggleWebhookAuth(req, res, next) {
  try {
    const { enabled } = req.body || {};
    if (typeof enabled !== 'boolean') {
      return res.status(400).json({
        success: false,
        message: 'Boolean field "enabled" is required.',
      });
    }

    const current = await getWebhookConfig();
    if (enabled && !current.auth_key_hash) {
      return res.status(400).json({
        success: false,
        message: 'Generate a Bearer auth key first before enabling authentication.',
      });
    }

    const updated = {
      ...current,
      auth_enabled: enabled,
    };
    await saveWebhookConfig(updated);

    const safeAuth = {
      enabled: Boolean(updated.auth_enabled && updated.auth_key_hash),
      configured: Boolean(updated.auth_key_hash),
      key_prefix: updated.auth_key_prefix || null,
      created_at: updated.auth_key_created_at || null,
    };
    logSafeAuthActivity(req, enabled ? 'enable_webhook_auth' : 'disable_webhook_auth', safeAuth);

    res.json({
      success: true,
      message: enabled
        ? 'Bearer authentication enabled for incoming webhooks.'
        : 'Bearer authentication disabled for incoming webhooks.',
      data: { auth: safeAuth },
    });
  } catch (error) {
    next(error);
  }
}

async function revokeWebhookAuthKey(req, res, next) {
  try {
    const current = await getWebhookConfig();
    const updated = {
      ...current,
      auth_enabled: false,
      auth_key_hash: null,
      auth_key_prefix: null,
      auth_key_created_at: null,
    };
    await saveWebhookConfig(updated);

    const safeAuth = {
      enabled: false,
      configured: false,
      key_prefix: null,
      created_at: null,
    };
    logSafeAuthActivity(req, 'revoke_webhook_auth_key', safeAuth);

    res.json({
      success: true,
      message: 'Bearer auth key revoked and authentication disabled.',
      data: { auth: safeAuth },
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
      data: { logs },
    });
  } catch (error) {
    next(error);
  }
}

function validateBusyHeaders(req, { requireHeaders = false } = {}) {
  const rawSection = req.headers?.['x-busy-section'];
  const rawAction = req.headers?.['x-busy-action'];
  const hasBusyHeaders = rawSection !== undefined || rawAction !== undefined;

  if (!requireHeaders && !hasBusyHeaders) {
    return { ok: true, isBusy: false, section: null, action: 'alter' };
  }

  const section = String(rawSection ?? '').trim().toLowerCase();
  const action = String(rawAction ?? '').trim().toLowerCase();

  if (section !== 'inventory') {
    return {
      ok: false,
      message: `Invalid or missing X-Busy-Section header '${rawSection ?? ''}'. Expected 'inventory'.`,
    };
  }

  if (!VALID_BUSY_ACTIONS.has(action)) {
    return {
      ok: false,
      message: `Invalid or missing X-Busy-Action header '${rawAction ?? ''}'. Expected 'alter' or 'view'.`,
    };
  }

  return { ok: true, isBusy: true, section, action };
}

async function createProductFromBusyView(sku, payload, fieldsCfg, isBusy) {
  const values = {
    sku,
    name: sku,
    stock_qty: 0,
    base_price: 0,
    sale_price: null,
    batch_number: null,
  };
  const extraProductCols = {};
  const validationErrors = [];

  for (const def of FIELD_DEFINITIONS) {
    if (def.key === 'sku') continue;
    const cfg = fieldsCfg[def.key];
    if (cfg.mode === 'ignore') continue;

    const entry = getValueByPath(payload, cfg.param);
    if (!entry.found) continue;

    // Missing or zero prices are omitted on BUSY events
    if (isBusy && PRICE_FIELD_KEYS.has(def.key) && isZeroOrEmptyPrice(entry.value)) {
      continue;
    }

    const parsed = parseFieldValue(def, entry.value);
    if (!parsed.valid) {
      validationErrors.push(`Invalid value for '${cfg.param}' (${def.label}): ${parsed.error}.`);
      continue;
    }

    if (def.key === 'name' && parsed.value) values.name = parsed.value;
    else if (def.key === 'stock_qty' && parsed.value !== null) values.stock_qty = parsed.value;
    else if (def.key === 'base_price' && parsed.value !== null) values.base_price = parsed.value;
    else if (def.key === 'sale_price') values.sale_price = parsed.value;
    else if (def.key === 'batch_number') values.batch_number = parsed.value;
    else if (cfg.mode === 'update' && def.column) {
      extraProductCols[def.column] = parsed.value;
    }
  }

  if (validationErrors.length > 0) {
    return {
      httpStatus: 400,
      body: {
        success: false,
        created: false,
        updated: false,
        message: validationErrors.join(' '),
        data: { sku, errors: validationErrors },
      },
    };
  }

  // If MRP (base_price) was omitted/zero but sale_price exists, mirror it so base_price NOT NULL is valid
  if (!values.base_price && values.sale_price) {
    values.base_price = values.sale_price;
  }

  const baseSlug = `${slugify(values.name) || 'product'}-${slugify(sku) || Date.now()}`.slice(0, 280);
  const insertCols = [
    'sku',
    'name',
    'slug',
    'product_type',
    'base_price',
    'sale_price',
    'stock_qty',
    'batch_number',
    'is_active',
  ];
  const insertVals = [
    values.sku,
    values.name,
    baseSlug,
    'simple',
    values.base_price,
    values.sale_price,
    values.stock_qty,
    values.batch_number,
    1,
  ];

  for (const [col, val] of Object.entries(extraProductCols)) {
    if (!insertCols.includes(col)) {
      insertCols.push(col);
      insertVals.push(val);
    }
  }

  const buildInsertSql = () =>
    `INSERT INTO products (${insertCols.map((c) => `\`${c}\``).join(', ')}) VALUES (${insertCols
      .map(() => '?')
      .join(', ')})`;

  let insertResult;
  try {
    insertResult = await query(buildInsertSql(), insertVals);
  } catch (dbErr) {
    if (dbErr && dbErr.code === 'ER_DUP_ENTRY') {
      const msg = String(dbErr.message || '');
      if (msg.includes('slug')) {
        insertVals[2] = `${baseSlug.slice(0, 270)}-${Date.now().toString(36)}`;
        insertResult = await query(buildInsertSql(), insertVals);
      } else {
        // Concurrent insert for same SKU — signal caller to retry update
        return { retryUpdate: true };
      }
    } else if (dbErr && dbErr.code === 'ER_NO_REFERENCED_ROW_2') {
      return {
        httpStatus: 400,
        body: {
          success: false,
          created: false,
          updated: false,
          message: 'Referenced category_id or brand_id does not exist.',
          data: { sku },
        },
      };
    } else {
      throw dbErr;
    }
  }

  const productId = insertResult.insertId;
  await query(
    `INSERT INTO inventory_log
      (product_id, variant_id, movement, qty, qty_before, qty_after, ref_type, note, performed_by)
     VALUES (?, NULL, 'in', ?, 0, ?, 'webhook', ?, NULL)`,
    [
      productId,
      values.stock_qty,
      values.stock_qty,
      `BUSY view snapshot created SKU ${sku} (stock: ${values.stock_qty}${
        values.batch_number ? `, batch: ${values.batch_number}` : ''
      })`,
    ]
  );

  if (values.stock_qty > 0) {
    eventBus.emit('inventory.adjusted', {
      product_id: productId,
      variant_id: null,
      qty_after: values.stock_qty,
      movement: 'in',
    });
  }

  return {
    httpStatus: 200,
    didUpdate: true,
    productId,
    body: {
      success: true,
      created: true,
      updated: true,
      action: 'view',
      message: `Product SKU '${sku}' created from snapshot.`,
      data: {
        matched: false,
        created: true,
        matched_type: 'product',
        product_id: productId,
        variant_id: null,
        sku,
        product_name: values.name,
        inventory_after: values.stock_qty,
        mrp: values.base_price,
        sale_price: values.sale_price,
        batch_number: values.batch_number,
      },
    },
  };
}

async function processSingleWebhookItem(payload, fieldsCfg, options = {}) {
  const { isBusy = false, action = 'alter', _isRetry = false } = options;

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {
      httpStatus: 400,
      body: {
        success: false,
        updated: false,
        message: 'Item payload must be a JSON object.',
      },
    };
  }

  // 1. Primary lookup key: SKU (always required, always match)
  const skuParam = fieldsCfg.sku.param;
  const skuEntry = getValueByPath(payload, skuParam);
  const sku =
    skuEntry.found && skuEntry.value !== null && skuEntry.value !== undefined
      ? String(skuEntry.value).trim()
      : '';

  if (!sku) {
    return {
      httpStatus: 400,
      body: {
        success: false,
        updated: false,
        message: `Missing or empty primary SKU parameter '${skuParam}'.`,
      },
    };
  }

  // 2. Find matching product or variant by SKU
  let matchedType = null;
  let productRow = null;
  let variantRow = null;

  const productRows = await query(
    'SELECT * FROM products WHERE sku = ? AND deleted_at IS NULL LIMIT 1',
    [sku]
  );

  if (productRows && productRows.length > 0) {
    matchedType = 'product';
    productRow = productRows[0];
  } else {
    const variantRows = await query(
      `SELECT v.*
       FROM product_variants v
       JOIN products p ON p.id = v.product_id
       WHERE v.sku = ? AND p.deleted_at IS NULL
       LIMIT 1`,
      [sku]
    );
    if (variantRows && variantRows.length > 0) {
      matchedType = 'variant';
      variantRow = variantRows[0];
      const parentRows = await query(
        'SELECT * FROM products WHERE id = ? AND deleted_at IS NULL LIMIT 1',
        [variantRow.product_id]
      );
      productRow = parentRows && parentRows.length > 0 ? parentRows[0] : null;
    }
  }

  // Handle missing SKU: `view` upserts, `alter` returns 404
  if (!matchedType || !productRow) {
    if (action === 'view' && !_isRetry) {
      const created = await createProductFromBusyView(sku, payload, fieldsCfg, isBusy);
      if (created.retryUpdate) {
        return processSingleWebhookItem(payload, fieldsCfg, { ...options, _isRetry: true });
      }
      return created;
    }

    return {
      httpStatus: 404,
      body: {
        success: false,
        updated: false,
        action,
        message: `SKU '${sku}' not found. No changes applied.`,
        data: {
          sku,
          matched: false,
        },
      },
    };
  }

  const getCurrentDbValue = (def) => {
    if (matchedType === 'variant' && def.variantColumn) {
      return variantRow[def.variantColumn];
    }
    return productRow[def.column];
  };

  // 3. Validate & parse all active non-SKU fields
  const validationErrors = [];
  const mismatches = [];
  const productUpdates = {};
  const variantUpdates = {};
  const changedFields = [];
  const matchedFields = [{ field: 'sku', param: skuParam, value: sku }];
  const ignoredPresent = [];
  const omittedPrices = [];

  for (const def of FIELD_DEFINITIONS) {
    if (def.key === 'sku') continue;
    const cfg = fieldsCfg[def.key];
    const entry = getValueByPath(payload, cfg.param);

    if (cfg.mode === 'ignore') {
      if (entry.found) ignoredPresent.push(def.key);
      continue;
    }

    if (!entry.found) {
      // Never replace missing fields with zero or null
      continue;
    }

    // BUSY spec: "Missing or zero prices are omitted."
    if (isBusy && PRICE_FIELD_KEYS.has(def.key) && isZeroOrEmptyPrice(entry.value)) {
      omittedPrices.push(def.key);
      continue;
    }

    const parsed = parseFieldValue(def, entry.value);
    if (!parsed.valid) {
      validationErrors.push(`Invalid value for '${cfg.param}' (${def.label}): ${parsed.error}.`);
      continue;
    }

    const currentValue = getCurrentDbValue(def);

    if (cfg.mode === 'match') {
      if (!valuesEqual(def, currentValue, parsed.value)) {
        mismatches.push({
          field: def.key,
          label: def.label,
          param: cfg.param,
          expected: currentValue,
          received: parsed.value,
        });
      } else {
        matchedFields.push({
          field: def.key,
          param: cfg.param,
          value: parsed.value,
        });
      }
    } else if (cfg.mode === 'update') {
      if (!valuesEqual(def, currentValue, parsed.value)) {
        if (matchedType === 'variant' && def.variantColumn) {
          variantUpdates[def.variantColumn] = parsed.value;
        } else {
          productUpdates[def.column] = parsed.value;
        }
        changedFields.push({
          field: def.key,
          label: def.label,
          param: cfg.param,
          target: matchedType === 'variant' && def.variantColumn ? 'variant' : 'product',
          before: currentValue,
          after: parsed.value,
        });
      }
    }
  }

  if (validationErrors.length > 0) {
    return {
      httpStatus: 400,
      body: {
        success: false,
        updated: false,
        action,
        message: validationErrors.join(' '),
        data: { sku, errors: validationErrors },
      },
    };
  }

  if (mismatches.length > 0) {
    return {
      httpStatus: 409,
      body: {
        success: false,
        updated: false,
        action,
        message: 'One or more match-only fields did not match the existing record. Update aborted.',
        data: {
          sku,
          matched: false,
          mismatches,
        },
      },
    };
  }

  const hasProductUpdates = Object.keys(productUpdates).length > 0;
  const hasVariantUpdates = Object.keys(variantUpdates).length > 0;

  if (!hasProductUpdates && !hasVariantUpdates) {
    return {
      httpStatus: 200,
      body: {
        success: true,
        updated: false,
        action,
        message: 'SKU matched and all checks passed. No field values required updating.',
        data: {
          matched: true,
          matched_type: matchedType,
          product_id: productRow.id,
          variant_id: variantRow ? variantRow.id : null,
          sku,
          product_name: productRow.name,
          matched_fields: matchedFields,
          updated_fields: [],
          ignored_fields_in_payload: ignoredPresent,
          ...(omittedPrices.length > 0 ? { omitted_zero_prices: omittedPrices } : {}),
        },
      },
    };
  }

  // 4. Execute updates inside try/catch for clean FK/constraint errors
  try {
    if (hasProductUpdates) {
      const cols = Object.keys(productUpdates);
      const setClause = cols.map((c) => `\`${c}\` = ?`).join(', ');
      const params = [...cols.map((c) => productUpdates[c]), productRow.id];
      await query(`UPDATE products SET ${setClause} WHERE id = ?`, params);
    }
    if (hasVariantUpdates && variantRow) {
      const cols = Object.keys(variantUpdates);
      const setClause = cols.map((c) => `\`${c}\` = ?`).join(', ');
      const params = [...cols.map((c) => variantUpdates[c]), variantRow.id];
      await query(`UPDATE product_variants SET ${setClause} WHERE id = ?`, params);
    }
  } catch (dbErr) {
    if (dbErr && dbErr.code === 'ER_NO_REFERENCED_ROW_2') {
      return {
        httpStatus: 400,
        body: {
          success: false,
          updated: false,
          action,
          message: 'Referenced category_id or brand_id does not exist.',
          data: { sku },
        },
      };
    }
    throw dbErr;
  }

  // 5. Log update in inventory_log
  const stockChange = changedFields.find((c) => c.field === 'stock_qty');
  const currentStock =
    matchedType === 'variant' ? Number(variantRow.stock_qty) : Number(productRow.stock_qty);
  const qtyBefore = stockChange ? Number(stockChange.before) : currentStock;
  const qtyAfter = stockChange ? Number(stockChange.after) : currentStock;

  const summary = changedFields
    .map((c) => `${c.field}: ${c.before ?? 'null'} -> ${c.after ?? 'null'}`)
    .join(', ');

  await query(
    `INSERT INTO inventory_log
      (product_id, variant_id, movement, qty, qty_before, qty_after, ref_type, note, performed_by)
     VALUES (?, ?, 'adjustment', ?, ?, ?, 'webhook', ?, NULL)`,
    [
      productRow.id,
      variantRow ? variantRow.id : null,
      Math.abs(qtyAfter - qtyBefore),
      qtyBefore,
      qtyAfter,
      `${isBusy ? `BUSY ${action}` : 'Webhook'} updated [${summary}] for SKU ${sku}`,
    ]
  );

  if (stockChange) {
    eventBus.emit('inventory.adjusted', {
      product_id: productRow.id,
      variant_id: variantRow ? variantRow.id : null,
      qty_after: qtyAfter,
      movement: 'adjustment',
    });
  }

  return {
    httpStatus: 200,
    didUpdate: true,
    productId: productRow.id,
    body: {
      success: true,
      updated: true,
      action,
      message: `Updated ${changedFields.length} field(s) successfully.`,
      data: {
        matched: true,
        matched_type: matchedType,
        product_id: productRow.id,
        variant_id: variantRow ? variantRow.id : null,
        sku,
        product_name:
          productUpdates.name !== undefined ? productUpdates.name : productRow.name,
        matched_fields: matchedFields,
        updated_fields: changedFields,
        ignored_fields_in_payload: ignoredPresent,
        ...(omittedPrices.length > 0 ? { omitted_zero_prices: omittedPrices } : {}),
        ...(stockChange
          ? { inventory_before: qtyBefore, inventory_after: qtyAfter }
          : {}),
      },
    },
  };
}

function resolveWebhookItems(body, itemsParam) {
  if (Array.isArray(body)) {
    return { isBatch: true, items: body };
  }
  if (!body || typeof body !== 'object') {
    return { isBatch: false, items: null };
  }

  const wrapped = getValueByPath(body, itemsParam);
  if (wrapped.found && Array.isArray(wrapped.value)) {
    return { isBatch: true, items: wrapped.value };
  }

  return { isBatch: false, items: [body] };
}

async function handleWebhookRequest(req, res, next, { requireBusyHeaders = false } = {}) {
  try {
    const config = await getWebhookConfig();

    // 1. Bearer authentication check (enforced when enabled in admin panel)
    const authCheck = verifyBearerToken(req, config);
    if (!authCheck.ok) {
      return res.status(401).json({
        success: false,
        message: authCheck.message,
      });
    }

    // 2. BUSY section/action header check
    const busyCheck = validateBusyHeaders(req, { requireHeaders: requireBusyHeaders });
    if (!busyCheck.ok) {
      return res.status(400).json({
        success: false,
        message: busyCheck.message,
      });
    }

  // 3. Ensure batch_number column exists when batch_number is active OR on BUSY `view` snapshot inserts
    if (
      (config.fields.batch_number && config.fields.batch_number.mode !== 'ignore') ||
      busyCheck.action === 'view'
    ) {
      await ensureBatchNumberColumns();
    }

    const { isBatch, items } = resolveWebhookItems(req.body, config.items_param);
    if (!items) {
      return res.status(400).json({
        success: false,
        updated: false,
        message: `Request body must be a JSON object, a JSON array, or an object containing an array at '${config.items_param}'.`,
      });
    }

    const itemOpts = {
      isBusy: busyCheck.isBusy,
      action: busyCheck.action,
    };

    if (isBatch) {
      if (items.length === 0) {
        return res.status(400).json({
          success: false,
          updated: false,
          message: 'Batch payload contains no items.',
        });
      }
      if (items.length > MAX_BATCH_SIZE) {
        return res.status(400).json({
          success: false,
          updated: false,
          message: `Batch size (${items.length}) exceeds the maximum allowed (${MAX_BATCH_SIZE} items per request).`,
        });
      }

      const results = [];
      let updatedCount = 0;
      let createdCount = 0;
      let unchangedCount = 0;
      let failedCount = 0;
      const failureStatuses = new Set();

      for (let idx = 0; idx < items.length; idx += 1) {
        const outcome = await processSingleWebhookItem(items[idx], config.fields, itemOpts);
        if (outcome.body.success) {
          if (outcome.body.created) createdCount += 1;
          else if (outcome.body.updated) updatedCount += 1;
          else unchangedCount += 1;
        } else {
          failedCount += 1;
          failureStatuses.add(outcome.httpStatus);
        }

        results.push({
          index: idx,
          status: outcome.httpStatus,
          ...outcome.body,
        });
      }

      const totalMutated = updatedCount + createdCount;
      if (totalMutated > 0) {
        eventBus.emit('product.changed', {
          batch_webhook: true,
          updated_count: totalMutated,
          source: busyCheck.isBusy ? 'busy_webhook' : 'webhook',
        });
        await revalidateAndWarmProductCache();
      }

      const summary = {
        total: items.length,
        created: createdCount,
        updated: updatedCount,
        unchanged: unchangedCount,
        failed: failedCount,
      };

      if (failedCount === 0) {
        return res.status(200).json({
          success: true,
          batch: true,
          action: busyCheck.action,
          message: `Processed ${items.length} item(s): ${createdCount} created, ${updatedCount} updated, ${unchangedCount} unchanged.`,
          summary,
          results,
        });
      }

      if (totalMutated === 0 && unchangedCount === 0) {
        const singleStatus = failureStatuses.size === 1 ? [...failureStatuses][0] : 400;
        return res.status(singleStatus).json({
          success: false,
          batch: true,
          action: busyCheck.action,
          message: `All ${items.length} item(s) failed to process.`,
          summary,
          results,
        });
      }

      return res.status(207).json({
        success: true,
        partial: true,
        batch: true,
        action: busyCheck.action,
        message: `Processed ${items.length} item(s): ${createdCount} created, ${updatedCount} updated, ${unchangedCount} unchanged, ${failedCount} failed.`,
        summary,
        results,
      });
    }

    // Single-item request
    const outcome = await processSingleWebhookItem(items[0], config.fields, itemOpts);
    if (outcome.didUpdate) {
      eventBus.emit('product.changed', {
        product_id: outcome.productId,
        source: busyCheck.isBusy ? 'busy_webhook' : 'webhook',
      });
      await revalidateAndWarmProductCache();
    }

    return res.status(outcome.httpStatus).json(outcome.body);
  } catch (error) {
    next(error);
  }
}

async function handleInventoryWebhook(req, res, next) {
  return handleWebhookRequest(req, res, next, { requireBusyHeaders: false });
}

async function handleBusyInventoryWebhook(req, res, next) {
  return handleWebhookRequest(req, res, next, { requireBusyHeaders: true });
}

module.exports = {
  FIELD_DEFINITIONS,
  BUSY_PRESET,
  BUSY_ROUTE_PATH,
  DEFAULT_WEBHOOK_CONFIG,
  MAX_BATCH_SIZE,
  normalizeConfig,
  getWebhookConfig,
  getInventoryWebhookConfig,
  updateInventoryWebhookConfig,
  generateWebhookAuthKey,
  toggleWebhookAuth,
  revokeWebhookAuthKey,
  getInventoryWebhookLogs,
  handleInventoryWebhook,
  handleBusyInventoryWebhook,
};
