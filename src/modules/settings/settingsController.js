const { query } = require('../../config/db');
const { bumpShippingVersion } = require('../../cache/shippingCache');
const { getOrSet } = require('../../cache/cacheAside');
const { KEYS, TTL } = require('../../cache/keys');
const eventBus = require('../../events/bus');

const DEFAULT_FOOTER_SETTINGS = {
  brand: {
    logo_url: '',
    logo_text: 'Provoke Playtech',
    about_text: 'Bringing joy to kids of all ages with premium toys, next-level RC cars, and educational games. Playtime never stops!',
    show_brand_column: true
  },
  column_count: 4,
  columns: [
    {
      id: 'col-shop',
      heading: 'Shop',
      type: 'links',
      custom_content: '',
      links: [
        { id: 'l-1', label: 'All Products', url: '/products', target: '_self', highlight: false },
        { id: 'l-2', label: 'RC Cars & Trucks', url: '/categories/rc-cars', target: '_self', highlight: false },
        { id: 'l-3', label: 'Action Figures', url: '/categories/action-figures', target: '_self', highlight: false },
        { id: 'l-4', label: 'Puzzles & Games', url: '/categories/puzzles', target: '_self', highlight: false },
        { id: 'l-5', label: 'Educational Toys', url: '/categories/educational', target: '_self', highlight: false },
        { id: 'l-6', label: 'Baby & Toddler', url: '/categories/toddler', target: '_self', highlight: false },
        { id: 'l-7', label: 'Apply as Reseller', url: '/account/apply-reseller', target: '_self', highlight: true }
      ]
    },
    {
      id: 'col-care',
      heading: 'Customer Care',
      type: 'links',
      custom_content: '',
      links: [
        { id: 'l-8', label: 'Track Your Order', url: '/account/orders', target: '_self', highlight: false },
        { id: 'l-9', label: 'Shipping & Returns', url: '/shipping-returns', target: '_self', highlight: false },
        { id: 'l-10', label: 'FAQ', url: '/faq', target: '_self', highlight: false },
        { id: 'l-11', label: 'Contact Us', url: '/contact', target: '_self', highlight: false }
      ]
    },
    {
      id: 'col-contact',
      heading: 'Contact Us',
      type: 'custom',
      custom_content: 'Email: hello@Provoke Playtech.com\nPhone: +1 (800) TOY-WORLD\nAddress: 123 Playtime Avenue, Fun City, TX 75001',
      links: []
    }
  ],
  social_media: {
    enabled: true,
    title: 'Follow Us',
    links: [
      { id: 'soc-fb', platform: 'facebook', url: '#', enabled: true },
      { id: 'soc-tw', platform: 'twitter', url: '#', enabled: true },
      { id: 'soc-ig', platform: 'instagram', url: '#', enabled: true },
      { id: 'soc-yt', platform: 'youtube', url: '#', enabled: true }
    ]
  },
  bottom_bar: {
    enabled: true,
    copyright_text: '© {year} Provoke Playtech Inc. All rights reserved.',
    links: [
      { id: 'bot-1', label: 'Privacy Policy', url: '/privacy', target: '_self' },
      { id: 'bot-2', label: 'Refund Policy', url: '/refund-policy', target: '_self' },
      { id: 'bot-3', label: 'Terms of Service', url: '/terms', target: '_self' },
      { id: 'bot-4', label: 'Shipping Policy', url: '/shipping-policy', target: '_self' }
    ]
  }
};

const DEFAULT_HEADER_SETTINGS = {
  logo_url: '',
  logo_text: '',
  logo_tagline: '',
  logo_width: 200,
  logo_width_mobile: 150,
  show_tagline: false,
  announcement_bar: {
    enabled: true,
    shipping_text: 'Free Shipping on Orders Above ₹999',
    discount_text: 'Get 10% OFF on First Order | Use Code: TOY10',
    returns_text: 'Easy Returns | 100% Original Products'
  },
  left_menu: [
    { id: 'lm-home', label: 'Home', url: '/', target: '_self', enabled: true, icon: 'none', children: [] },
    { id: 'lm-shop', label: 'Shop', url: '/products', target: '_self', enabled: true, icon: 'none', children: [] },
    { id: 'lm-categories', label: 'Categories', url: '/categories', target: '_self', enabled: true, icon: 'none', children: [] },
    { id: 'lm-offers', label: 'Offers', url: '/offers', target: '_self', enabled: true, icon: 'none', children: [] },
    { id: 'lm-gallery', label: 'Gallery', url: '/gallery', target: '_self', enabled: true, icon: 'none', children: [] },
    { id: 'lm-blogs', label: 'Blogs', url: '/blogs', target: '_self', enabled: true, icon: 'none', children: [] }
  ],
  right_menu: [
    { id: 'rm-contact', label: 'Contact Us', url: 'tel:+919999999999', target: '_self', enabled: true, icon: 'phone', children: [] }
  ]
};

const DEFAULT_STORE_BRAND_SETTINGS = {
  store_name: 'Provoke Playtech',
  store_tagline: 'Premium Toys & Next-Gen Gadgets',
  logo_url: '',
  gstin: '27AABCU9603R1ZM',
  email: 'support@provokeplaytech.com',
  phone: '+91 98765 43210',
  address_line1: '123 Playtech Avenue',
  address_line2: 'Industrial Area, Phase 2',
  city: 'Mumbai',
  state: 'Maharashtra',
  pin_code: '400001',
  country: 'India',
  invoice_footer: 'Thank you for choosing Provoke Playtech! For support or returns, visit provokeplaytech.com or email support@provokeplaytech.com. This is a computer generated tax invoice.'
};

const STORE_BRAND_REDIS_KEY = 'settings:store_brand';
const STORE_BRAND_CACHE_TTL = 86400; // 24 hours

async function getStoreBrandConfig() {
  try {
    const redisClient = require('../../config/redis');
    if (redisClient && redisClient.status === 'ready') {
      const cached = await redisClient.get(STORE_BRAND_REDIS_KEY);
      if (cached) {
        return JSON.parse(cached);
      }
    }
  } catch (err) {
    console.warn('[Redis] Store brand cache read error:', err.message);
  }

  try {
    const rows = await query("SELECT setting_value FROM settings WHERE setting_key = 'store_brand_settings' LIMIT 1");
    let config = { ...DEFAULT_STORE_BRAND_SETTINGS };
    if (rows && rows.length > 0 && rows[0].setting_value) {
      try {
        const parsed = JSON.parse(rows[0].setting_value);
        config = { ...config, ...parsed };
      } catch (e) {
        console.error('Failed to parse store_brand_settings JSON:', e);
      }
    }

    try {
      const redisClient = require('../../config/redis');
      if (redisClient && redisClient.status === 'ready') {
        await redisClient.setex(STORE_BRAND_REDIS_KEY, STORE_BRAND_CACHE_TTL, JSON.stringify(config));
      }
    } catch (_) {}

    return config;
  } catch (e) {
    console.error('[getStoreBrandConfig] Database read error:', e.message);
    return DEFAULT_STORE_BRAND_SETTINGS;
  }
}

async function getStoreBrandSettings(req, res, next) {
  try {
    const config = await getStoreBrandConfig();
    res.json({ success: true, data: config });
  } catch (error) {
    next(error);
  }
}

async function updateStoreBrandSettings(req, res, next) {
  try {
    const data = req.body;
    if (!data || typeof data !== 'object') {
      return res.status(400).json({ success: false, message: 'Valid settings object required' });
    }

    const current = await getStoreBrandConfig();
    const updated = {
      store_name: String(data.store_name ?? current.store_name ?? '').trim() || DEFAULT_STORE_BRAND_SETTINGS.store_name,
      store_tagline: String(data.store_tagline ?? current.store_tagline ?? '').trim(),
      logo_url: String(data.logo_url ?? current.logo_url ?? '').trim(),
      gstin: String(data.gstin ?? current.gstin ?? '').trim(),
      email: String(data.email ?? current.email ?? '').trim(),
      phone: String(data.phone ?? current.phone ?? '').trim(),
      address_line1: String(data.address_line1 ?? current.address_line1 ?? '').trim(),
      address_line2: String(data.address_line2 ?? current.address_line2 ?? '').trim(),
      city: String(data.city ?? current.city ?? '').trim(),
      state: String(data.state ?? current.state ?? '').trim(),
      pin_code: String(data.pin_code ?? current.pin_code ?? '').trim(),
      country: String(data.country ?? current.country ?? '').trim() || 'India',
      invoice_footer: String(data.invoice_footer ?? current.invoice_footer ?? '').trim()
    };

    const jsonStr = JSON.stringify(updated);
    await query(
      `INSERT INTO settings (setting_key, setting_value, setting_group, description)
       VALUES ('store_brand_settings', ?, 'general', 'Brand details, GSTIN, and Invoice footer configurations')
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), setting_group = 'general'`,
      [jsonStr]
    );

    // Warm / Update Redis cache immediately
    try {
      const redisClient = require('../../config/redis');
      if (redisClient && redisClient.status === 'ready') {
        await redisClient.setex(STORE_BRAND_REDIS_KEY, STORE_BRAND_CACHE_TTL, jsonStr);
      }
    } catch (redisErr) {
      console.warn('[Redis] Store brand cache update error:', redisErr.message);
    }

    res.json({
      success: true,
      message: 'Store brand & invoice settings updated successfully',
      data: updated
    });
  } catch (error) {
    next(error);
  }
}

async function getPublicSettings(req, res, next) {
  try {
    const formatted = await getOrSet(KEYS.settingsPublic(), TTL.SETTINGS_PUBLIC, async () => {
      const settings = await query("SELECT setting_key, setting_value FROM settings WHERE setting_group IN ('general', 'payment', 'shipping', 'search', 'footer')");
      const map = {};
      settings.forEach((s) => {
        map[s.setting_key] = s.setting_value;
      });
      return map;
    });
    res.set('Cache-Control', 'public, s-maxage=120, stale-while-revalidate=600');
    res.json({ success: true, data: { settings: formatted } });
  } catch (error) {
    next(error);
  }
}

function normalizeMenuItem(item, fallbackId) {
  if (!item || typeof item !== 'object') return null;
  const children = Array.isArray(item.children)
    ? item.children
        .map((c, idx) => {
          if (!c || typeof c !== 'object') return null;
          return {
            id: String(c.id || `${fallbackId}-c-${idx}`),
            label: String(c.label ?? '').trim(),
            url: String(c.url ?? '').trim() || '#',
            target: c.target === '_blank' ? '_blank' : '_self',
            enabled: c.enabled !== false && c.enabled !== 0
          };
        })
        .filter(Boolean)
    : [];

  return {
    id: String(item.id || fallbackId),
    label: String(item.label ?? '').trim(),
    url: String(item.url ?? '').trim() || '#',
    target: item.target === '_blank' ? '_blank' : '_self',
    enabled: item.enabled !== false && item.enabled !== 0,
    icon: typeof item.icon === 'string' && item.icon ? item.icon : 'none',
    children
  };
}

function normalizeHeaderSettings(parsed) {
  if (!parsed || typeof parsed !== 'object') return DEFAULT_HEADER_SETTINGS;
  return {
    ...DEFAULT_HEADER_SETTINGS,
    ...parsed,
    announcement_bar: {
      ...DEFAULT_HEADER_SETTINGS.announcement_bar,
      ...(parsed.announcement_bar || {})
    },
    left_menu: Array.isArray(parsed.left_menu)
      ? parsed.left_menu.map((item, idx) => normalizeMenuItem(item, `lm-${idx}`)).filter(Boolean)
      : DEFAULT_HEADER_SETTINGS.left_menu,
    right_menu: Array.isArray(parsed.right_menu)
      ? parsed.right_menu.map((item, idx) => normalizeMenuItem(item, `rm-${idx}`)).filter(Boolean)
      : DEFAULT_HEADER_SETTINGS.right_menu
  };
}

async function getHeaderSettings(req, res, next) {
  try {
    try {
      const redisClient = require('../../config/redis');
      if (redisClient && redisClient.status === 'ready') {
        const cached = await redisClient.get('settings:header');
        if (cached) {
          return res.json({ success: true, data: normalizeHeaderSettings(JSON.parse(cached)) });
        }
      }
    } catch (_) {}

    const rows = await query("SELECT setting_value FROM settings WHERE setting_key = 'header_settings' LIMIT 1");
    let data = DEFAULT_HEADER_SETTINGS;
    if (rows && rows.length > 0 && rows[0].setting_value) {
      try {
        data = normalizeHeaderSettings(JSON.parse(rows[0].setting_value));
      } catch (e) {
        console.error('Failed to parse header_settings JSON:', e);
      }
    }

    try {
      const redisClient = require('../../config/redis');
      if (redisClient && redisClient.status === 'ready') {
        await redisClient.setex('settings:header', 3600, JSON.stringify(data));
      }
    } catch (_) {}

    res.set('Cache-Control', 'public, s-maxage=120, stale-while-revalidate=600');
    return res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

async function updateHeaderSettings(req, res, next) {
  try {
    const headerData = req.body;
    if (!headerData || typeof headerData !== 'object') {
      return res.status(400).json({ success: false, message: 'Valid header configuration object required' });
    }

    const normalized = normalizeHeaderSettings(headerData);
    const jsonStr = JSON.stringify(normalized);
    await query(
      `INSERT INTO settings (setting_key, setting_value, setting_group, description)
       VALUES ('header_settings', ?, 'general', 'Storefront dynamic header and logo configuration')
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), setting_group = 'general'`,
      [jsonStr]
    );

    try {
      const redisClient = require('../../config/redis');
      if (redisClient && redisClient.status === 'ready') {
        await redisClient.setex('settings:header', 3600, jsonStr);
      }
    } catch (_) { }

    eventBus.emit('settings.changed', { key: 'header_settings' });
    res.json({ success: true, message: 'Header configuration saved successfully', data: normalized });
  } catch (error) {
    next(error);
  }
}

async function getFooterSettings(req, res, next) {
  try {
    const data = await getOrSet('settings:footer', TTL.SETTINGS_PUBLIC, async () => {
      const rows = await query("SELECT setting_value FROM settings WHERE setting_key = 'footer_settings' LIMIT 1");
      if (rows && rows.length > 0 && rows[0].setting_value) {
        try {
          return JSON.parse(rows[0].setting_value);
        } catch (e) {
          console.error('Failed to parse footer_settings JSON:', e);
        }
      }
      return DEFAULT_FOOTER_SETTINGS;
    });
    res.set('Cache-Control', 'public, s-maxage=120, stale-while-revalidate=600');
    return res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

async function updateFooterSettings(req, res, next) {
  try {
    const footerData = req.body;
    if (!footerData || typeof footerData !== 'object') {
      return res.status(400).json({ success: false, message: 'Valid footer configuration object required' });
    }

    const jsonStr = JSON.stringify(footerData);
    await query(
      `INSERT INTO settings (setting_key, setting_value, setting_group, description)
       VALUES ('footer_settings', ?, 'footer', 'Storefront dynamic footer configuration')
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), setting_group = 'footer'`,
      [jsonStr]
    );

    // Try flushing redis cache if present
    try {
      const redisClient = require('../../config/redis');
      if (redisClient && redisClient.status === 'ready') {
        await redisClient.del('settings:footer');
      }
    } catch (_) { }

    eventBus.emit('settings.changed', { key: 'footer_settings' });
    res.json({ success: true, message: 'Footer configuration saved successfully', data: footerData });
  } catch (error) {
    next(error);
  }
}

async function getAllSettings(req, res, next) {
  try {
    const settings = await query('SELECT * FROM settings ORDER BY setting_group ASC, setting_key ASC');
    res.json({ success: true, data: { settings } });
  } catch (error) {
    next(error);
  }
}

async function bulkUpdateSettings(req, res, next) {
  try {
    const { settings } = req.body; // Array of { setting_key, setting_value } or Object { key: value }
    if (!settings) {
      return res.status(400).json({ success: false, message: 'Settings payload is required' });
    }

    if (Array.isArray(settings)) {
      for (const item of settings) {
        const group = item.setting_key.startsWith('footer_') ? 'footer' : 'shipping';
        await query(
          'INSERT INTO settings (setting_key, setting_value, setting_group) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)',
          [item.setting_key, item.setting_value, group]
        );
      }
    } else if (typeof settings === 'object') {
      for (const [key, value] of Object.entries(settings)) {
        const group = key.startsWith('footer_') ? 'footer' : 'shipping';
        await query(
          'INSERT INTO settings (setting_key, setting_value, setting_group) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)',
          [key, String(value), group]
        );
      }
    }

    await bumpShippingVersion();
    eventBus.emit('settings.changed', { bulk: true });
    res.json({ success: true, message: 'Settings updated successfully' });
  } catch (error) {
    next(error);
  }
}

async function updateSingleSetting(req, res, next) {
  try {
    const { key } = req.params;
    const { value } = req.body;
    if (value === undefined) {
      return res.status(400).json({ success: false, message: 'Setting value required' });
    }

    await query('UPDATE settings SET setting_value = ? WHERE setting_key = ?', [String(value), key]);
    await bumpShippingVersion();
    eventBus.emit('settings.changed', { key });
    res.json({ success: true, message: `Setting '${key}' updated` });
  } catch (error) {
    next(error);
  }
}

async function flushCache(req, res, next) {
  try {
    const redisClient = require('../../config/redis');
    if (redisClient && redisClient.status === 'ready') {
      await redisClient.flushall();
    }
    res.json({
      success: true,
      message: 'Redis cache flushed successfully'
    });
  } catch (error) {
    next(error);
  }
}

const DEFAULT_HOMEPAGE_CATEGORIES_SETTINGS = {
  enabled: true,
  title: 'Shop by Category',
  subtitle: '',
  selection_mode: 'auto', // 'auto' | 'custom'
  category_ids: [],       // ordered array of numeric IDs when selection_mode === 'custom'
  max_items: 12,          // 0 = show all
  per_row_desktop: 6,     // 3 | 4 | 5 | 6 | 8
  per_row_tablet: 4,      // 2 | 3 | 4
  per_row_mobile: 2,      // 2 | 3
  image_shape: 'rounded', // 'rounded' | 'square' | 'circle'
  card_style: 'card',     // 'card' | 'minimal'
  show_names: true,
  show_view_all: true,
  view_all_label: 'View All Categories',
  view_all_url: '/categories'
};

const HOMEPAGE_CATEGORIES_REDIS_KEY = 'settings:homepage_categories';

function normalizeHomepageCategoriesSettings(raw) {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_HOMEPAGE_CATEGORIES_SETTINGS };
  const clamp = (val, min, max, fallback) => {
    const n = parseInt(val, 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  };

  const validShapes = new Set(['rounded', 'square', 'circle']);
  const validStyles = new Set(['card', 'minimal']);

  return {
    enabled: raw.enabled !== false && raw.enabled !== 0 && raw.enabled !== '0',
    title: typeof raw.title === 'string' ? raw.title.trim() : DEFAULT_HOMEPAGE_CATEGORIES_SETTINGS.title,
    subtitle: typeof raw.subtitle === 'string' ? raw.subtitle.trim() : '',
    selection_mode: raw.selection_mode === 'custom' ? 'custom' : 'auto',
    category_ids: Array.isArray(raw.category_ids)
      ? [...new Set(raw.category_ids.map((id) => parseInt(id, 10)).filter((id) => Number.isFinite(id) && id > 0))]
      : [],
    max_items: raw.max_items === 0 || raw.max_items === '0' ? 0 : clamp(raw.max_items, 1, 60, DEFAULT_HOMEPAGE_CATEGORIES_SETTINGS.max_items),
    per_row_desktop: clamp(raw.per_row_desktop, 2, 8, DEFAULT_HOMEPAGE_CATEGORIES_SETTINGS.per_row_desktop),
    per_row_tablet: clamp(raw.per_row_tablet, 2, 6, DEFAULT_HOMEPAGE_CATEGORIES_SETTINGS.per_row_tablet),
    per_row_mobile: clamp(raw.per_row_mobile, 1, 4, DEFAULT_HOMEPAGE_CATEGORIES_SETTINGS.per_row_mobile),
    image_shape: validShapes.has(raw.image_shape) ? raw.image_shape : 'rounded',
    card_style: validStyles.has(raw.card_style) ? raw.card_style : 'card',
    show_names: raw.show_names !== false && raw.show_names !== 0 && raw.show_names !== '0',
    show_view_all: raw.show_view_all !== false && raw.show_view_all !== 0 && raw.show_view_all !== '0',
    view_all_label:
      typeof raw.view_all_label === 'string' && raw.view_all_label.trim()
        ? raw.view_all_label.trim().slice(0, 60)
        : DEFAULT_HOMEPAGE_CATEGORIES_SETTINGS.view_all_label,
    view_all_url:
      typeof raw.view_all_url === 'string' && raw.view_all_url.trim()
        ? raw.view_all_url.trim().slice(0, 200)
        : DEFAULT_HOMEPAGE_CATEGORIES_SETTINGS.view_all_url
  };
}

function triggerHomepageCategoriesRevalidation() {
  const secret = process.env.REVALIDATION_SECRET || 'ecom_policy_secret_2026';
  const frontendUrls = [
    'http://127.0.0.1:3000',
    'http://localhost:3000',
    process.env.FRONTEND_URL
  ].filter(Boolean);

  for (const baseUrl of frontendUrls) {
    try {
      const url = `${baseUrl.replace(/\/$/, '')}/api/revalidate?secret=${encodeURIComponent(secret)}&tag=homepage-categories&path=${encodeURIComponent('/')}`;
      fetch(url, { method: 'POST' }).catch(() => {});
    } catch (_) {}
  }
}

async function getHomepageCategoriesSettings(req, res, next) {
  try {
    try {
      const redisClient = require('../../config/redis');
      if (redisClient && redisClient.status === 'ready') {
        const cached = await redisClient.get(HOMEPAGE_CATEGORIES_REDIS_KEY);
        if (cached) {
          return res.json({ success: true, data: normalizeHomepageCategoriesSettings(JSON.parse(cached)) });
        }
      }
    } catch (_) {}

    const rows = await query("SELECT setting_value FROM settings WHERE setting_key = 'homepage_categories_section' LIMIT 1");
    let data = { ...DEFAULT_HOMEPAGE_CATEGORIES_SETTINGS };
    if (rows && rows.length > 0 && rows[0].setting_value) {
      try {
        data = normalizeHomepageCategoriesSettings(JSON.parse(rows[0].setting_value));
      } catch (e) {
        console.error('Failed to parse homepage_categories_section JSON:', e);
      }
    }

    try {
      const redisClient = require('../../config/redis');
      if (redisClient && redisClient.status === 'ready') {
        await redisClient.setex(HOMEPAGE_CATEGORIES_REDIS_KEY, 3600, JSON.stringify(data));
      }
    } catch (_) {}

    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

async function updateHomepageCategoriesSettings(req, res, next) {
  try {
    if (!req.body || typeof req.body !== 'object') {
      return res.status(400).json({ success: false, message: 'Valid configuration object required' });
    }

    const normalized = normalizeHomepageCategoriesSettings(req.body);
    const jsonStr = JSON.stringify(normalized);
    await query(
      `INSERT INTO settings (setting_key, setting_value, setting_group, description)
       VALUES ('homepage_categories_section', ?, 'general', 'Homepage Shop by Category layout, order, and selection settings')
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), setting_group = 'general'`,
      [jsonStr]
    );

    try {
      const redisClient = require('../../config/redis');
      if (redisClient && redisClient.status === 'ready') {
        await redisClient.setex(HOMEPAGE_CATEGORIES_REDIS_KEY, 3600, jsonStr);
      }
    } catch (_) {}

    triggerHomepageCategoriesRevalidation();

    res.json({
      success: true,
      message: 'Shop by Category settings saved successfully',
      data: normalized
    });
  } catch (error) {
    next(error);
  }
}

module.exports = {
  getPublicSettings,
  getHeaderSettings,
  updateHeaderSettings,
  getFooterSettings,
  updateFooterSettings,
  getAllSettings,
  bulkUpdateSettings,
  updateSingleSetting,
  flushCache,
  getStoreBrandConfig,
  getStoreBrandSettings,
  updateStoreBrandSettings,
  getHomepageCategoriesSettings,
  updateHomepageCategoriesSettings,
  normalizeHomepageCategoriesSettings,
  DEFAULT_HEADER_SETTINGS,
  DEFAULT_FOOTER_SETTINGS,
  DEFAULT_STORE_BRAND_SETTINGS,
  DEFAULT_HOMEPAGE_CATEGORIES_SETTINGS
};
