const { query } = require('../../config/db');
const StorageService = require('../../utils/bunnyUpload');
const { resolvePrice } = require('../../utils/priceResolver');
const redisClient = require('../../config/redis');
const { purgePattern } = require('../../cache/cacheAside');
const { TTL } = require('../../cache/keys');

let _cachedProductsTtl = { value: 300, expiresAt: 0 };

async function getProductsCacheTtl() {
  const now = Date.now();
  if (_cachedProductsTtl.expiresAt > now) {
    return _cachedProductsTtl.value;
  }
  let ttl = TTL.PRODUCTS_LIST || 300;
  try {
    const settingRows = await query('SELECT setting_value FROM settings WHERE setting_key = ?', ['cache_ttl_products']);
    if (settingRows && settingRows.length > 0 && settingRows[0].setting_value) {
      ttl = parseInt(settingRows[0].setting_value, 10) || ttl;
    }
  } catch (e) {}
  _cachedProductsTtl = { value: ttl, expiresAt: now + 60000 };
  return ttl;
}

function triggerFrontendProductRevalidation(slug = null) {
  const secret = process.env.REVALIDATION_SECRET || 'ecom_policy_secret_2026';
  const frontendUrls = [
    'http://127.0.0.1:3000',
    process.env.FRONTEND_URL,
  ].filter(Boolean);

  for (const baseUrl of frontendUrls) {
    try {
      const qs = new URLSearchParams({ secret, tag: 'products', path: '/' });
      if (slug) qs.set('slug', slug);
      fetch(`${baseUrl.replace(/\/$/, '')}/api/revalidate?${qs.toString()}`, {
        method: 'POST',
        signal: AbortSignal.timeout(3000),
      }).catch(() => {});
    } catch (_) {}
  }
}

function computeTierPrice(originalPrice, tier) {
  if (tier.tier_type === 'percent_off') {
    const disc = (originalPrice * parseFloat(tier.value)) / 100;
    return { unit_price: Math.max(0, originalPrice - disc), discount_applied: disc, source: `bulk_tier:${tier.tier_type}` };
  }
  if (tier.tier_type === 'flat_price') {
    const unit = parseFloat(tier.value);
    return { unit_price: unit, discount_applied: Math.max(0, originalPrice - unit), source: `bulk_tier:${tier.tier_type}` };
  }
  if (tier.tier_type === 'flat_off') {
    const disc = parseFloat(tier.value);
    return { unit_price: Math.max(0, originalPrice - disc), discount_applied: disc, source: `bulk_tier:${tier.tier_type}` };
  }
  return null;
}

function findBestBulkTier(bulkRows, variantId, role, qty = 1) {
  let best = null;
  for (const tier of bulkRows) {
    if (tier.is_active !== 1) continue;
    const tierVarId = tier.variant_id === null || tier.variant_id === undefined ? null : Number(tier.variant_id);
    if (tierVarId !== null && tierVarId !== (variantId ? Number(variantId) : null)) continue;
    if (tier.applies_to !== 'both' && tier.applies_to !== role) continue;
    if (Number(tier.min_qty) > qty) continue;
    if (tier.max_qty !== null && tier.max_qty !== undefined && Number(tier.max_qty) < qty) continue;
    if (!best) {
      best = tier;
      continue;
    }
    const minDiff = Number(tier.min_qty) - Number(best.min_qty);
    if (minDiff > 0 || (minDiff === 0 && (tierVarId || 0) > (Number(best.variant_id) || 0))) {
      best = tier;
    }
  }
  return best;
}

function findBestMoq(moqRows, variantId, retailerMoqOverride = null) {
  let moq = 1;
  const vId = variantId ? Number(variantId) : null;
  let matched = null;
  for (const row of moqRows) {
    const rVarId = row.variant_id === null || row.variant_id === undefined ? null : Number(row.variant_id);
    if (rVarId === vId && vId !== null) {
      matched = row;
      break;
    }
    if (rVarId === null && !matched) {
      matched = row;
    }
  }
  if (matched) moq = matched.min_qty;
  if (retailerMoqOverride) moq = retailerMoqOverride;
  return moq;
}

function getListProductsCacheKey(queryObj, user = null) {
  const {
    category_id = '',
    brand_id = '',
    badge_id = '',
    is_featured = '',
    search = '',
    sku = '',
    min_price = '',
    max_price = '',
    in_stock = '',
    stock_status = '',
    min_rating = '',
    status = '',
    is_active = '',
    created_from = '',
    created_to = '',
    sort = 'created_at_desc',
    page = 1,
    limit = 20
  } = queryObj;
  const stockVal = stock_status || in_stock || '';
  const statusVal = status !== undefined && status !== '' ? status : (is_active !== undefined ? is_active : '');
  const role = user?.role || 'guest';
  let scope = 'role_public';
  if (role === 'retailer' && user?.id) {
    scope = `user_${user.id}:role_retailer`;
  } else if (['admin', 'superadmin', 'inventory_manager'].includes(role)) {
    scope = 'role_admin';
  }
  return `products_list:${category_id}:${brand_id}:${badge_id}:${is_featured}:${search}:${sku}:${min_price}:${max_price}:${stockVal}:${min_rating}:${statusVal}:${created_from}:${created_to}:${sort}:${page}:${limit}:${scope}`;
}

async function executeListProductsQuery(queryParams, user = null) {
  const {
    category_id,
    brand_id,
    badge_id,
    is_featured,
    search,
    sku,
    min_price,
    max_price,
    in_stock,
    stock_status,
    min_rating,
    status,
    is_active,
    created_from,
    created_to,
    sort = 'created_at_desc',
    page = 1,
    limit = 20
  } = queryParams;

  const offset = (parseInt(page, 10) - 1) * parseInt(limit, 10);
  let whereClause = 'WHERE p.deleted_at IS NULL';
  const params = [];

  const isAdminUser = user && ['admin', 'superadmin', 'inventory_manager'].includes(user.role);
  const effectiveStatus = status !== undefined && status !== '' ? status : (is_active !== undefined && is_active !== '' ? is_active : null);

  if (effectiveStatus !== null && effectiveStatus !== 'all') {
    if (effectiveStatus === 'active' || effectiveStatus === '1' || effectiveStatus === 1 || effectiveStatus === true || effectiveStatus === 'true') {
      whereClause += ' AND p.is_active = 1';
    } else if (effectiveStatus === 'inactive' || effectiveStatus === '0' || effectiveStatus === 0 || effectiveStatus === false || effectiveStatus === 'false') {
      whereClause += ' AND p.is_active = 0';
    }
  } else if (!isAdminUser && effectiveStatus === null) {
    whereClause += ' AND p.is_active = 1';
  }

  if (category_id) {
    const categories = category_id.toString().split(',').map(s => s.trim()).filter(Boolean);
    if (categories.length === 1) {
      whereClause += ' AND p.category_id = ?';
      params.push(categories[0]);
    } else if (categories.length > 1) {
      whereClause += ` AND p.category_id IN (${categories.map(() => '?').join(',')})`;
      params.push(...categories);
    }
  }

  if (brand_id) {
    const brands = brand_id.toString().split(',').map(s => s.trim()).filter(Boolean);
    if (brands.length === 1) {
      whereClause += ' AND p.brand_id = ?';
      params.push(brands[0]);
    } else if (brands.length > 1) {
      whereClause += ` AND p.brand_id IN (${brands.map(() => '?').join(',')})`;
      params.push(...brands);
    }
  }

  if (badge_id) {
    const badges = badge_id.toString().split(',').map(s => s.trim()).filter(Boolean);
    if (badges.length > 0) {
      whereClause += ` AND p.id IN (SELECT product_id FROM product_badges WHERE badge_id IN (${badges.map(() => '?').join(',')}))`;
      params.push(...badges);
    }
  }

  if (is_featured !== undefined && is_featured !== '') {
    whereClause += ' AND p.is_featured = ?';
    params.push(is_featured === 'true' || is_featured === '1' || is_featured === 1 ? 1 : 0);
  }

  if (search) {
    whereClause += ' AND (p.name LIKE ? OR p.short_desc LIKE ? OR p.sku LIKE ?)';
    params.push(`%${search}%`, `%${search}%`, `%${search}%`);
  }

  if (sku) {
    whereClause += ' AND p.sku LIKE ?';
    params.push(`%${sku}%`);
  }

  if (min_price) {
    whereClause += ' AND COALESCE(p.sale_price, p.base_price, (SELECT MIN(price) FROM product_variants WHERE product_id = p.id)) >= ?';
    params.push(parseFloat(min_price));
  }

  if (max_price) {
    whereClause += ' AND COALESCE(p.sale_price, p.base_price, (SELECT MIN(price) FROM product_variants WHERE product_id = p.id)) <= ?';
    params.push(parseFloat(max_price));
  }

  if (stock_status) {
    if (stock_status === 'in_stock') {
      whereClause += ' AND (p.stock_qty > 0 OR p.product_type = \'variable\')';
    } else if (stock_status === 'out_of_stock') {
      whereClause += ' AND p.stock_qty <= 0 AND p.product_type != \'variable\'';
    } else if (stock_status === 'low_stock') {
      whereClause += ' AND p.stock_qty <= p.low_stock_threshold';
    }
  } else if (in_stock !== undefined && in_stock !== '') {
    if (in_stock === 'true' || in_stock === '1' || in_stock === 1) {
      whereClause += ' AND (p.stock_qty > 0 OR p.product_type = \'variable\')';
    } else if (in_stock === 'false' || in_stock === '0' || in_stock === 0) {
      whereClause += ' AND p.stock_qty <= 0 AND p.product_type != \'variable\'';
    }
  }

  if (created_from) {
    whereClause += ' AND DATE(p.created_at) >= ?';
    params.push(created_from);
  }

  if (created_to) {
    whereClause += ' AND DATE(p.created_at) <= ?';
    params.push(created_to);
  }

  let havingClause = '';
  const havingParams = [];
  if (min_rating) {
    havingClause = 'HAVING avg_rating >= ?';
    havingParams.push(parseFloat(min_rating));
  }

  let orderBy = 'ORDER BY p.id DESC';
  if (sort === 'price_asc' || sort === 'price_low') {
    orderBy = 'ORDER BY COALESCE(p.sale_price, p.base_price, (SELECT MIN(price) FROM product_variants WHERE product_id = p.id)) ASC';
  } else if (sort === 'price_desc' || sort === 'price_high') {
    orderBy = 'ORDER BY COALESCE(p.sale_price, p.base_price, (SELECT MIN(price) FROM product_variants WHERE product_id = p.id)) DESC';
  } else if (sort === 'name_asc') {
    orderBy = 'ORDER BY p.name ASC';
  } else if (sort === 'name_desc') {
    orderBy = 'ORDER BY p.name DESC';
  } else if (sort === 'oldest' || sort === 'created_at_asc') {
    orderBy = 'ORDER BY p.created_at ASC, p.id ASC';
  } else if (sort === 'newest' || sort === 'created_at_desc') {
    orderBy = 'ORDER BY p.created_at DESC, p.id DESC';
  } else if (sort === 'stock_asc') {
    orderBy = 'ORDER BY p.stock_qty ASC';
  } else if (sort === 'stock_desc') {
    orderBy = 'ORDER BY p.stock_qty DESC';
  } else if (sort === 'sku_asc') {
    orderBy = 'ORDER BY p.sku ASC';
  } else if (sort === 'sku_desc') {
    orderBy = 'ORDER BY p.sku DESC';
  }

  let countSql;
  let countQueryParams;
  if (havingClause) {
    countSql = `
      SELECT COUNT(*) as total FROM (
        SELECT p.id,
               (SELECT ROUND(AVG(rating),1) FROM product_reviews WHERE product_id = p.id AND status = 'approved') as avg_rating
        FROM products p
        ${whereClause}
        ${havingClause}
      ) as t
    `;
    countQueryParams = [...params, ...havingParams];
  } else {
    countSql = `SELECT COUNT(*) as total FROM products p ${whereClause}`;
    countQueryParams = params;
  }
  const [{ total }] = await query(countSql, countQueryParams);

  const productsSql = `
    SELECT p.id, p.category_id, p.brand_id, p.name, p.slug, p.product_type,
           p.base_price, p.sale_price, p.cost_price, p.sku, p.stock_qty,
           p.low_stock_threshold, p.track_inventory, p.is_active, p.is_featured, p.created_at,
           c.name as category_name, c.slug as category_slug, b.name as brand_name,
           (SELECT url FROM product_images WHERE product_id = p.id ORDER BY is_primary DESC, sort_order ASC LIMIT 1) as primary_image,
           (SELECT ROUND(AVG(rating),1) FROM product_reviews WHERE product_id = p.id AND status = 'approved') as avg_rating,
           (SELECT COUNT(*) FROM product_reviews WHERE product_id = p.id AND status = 'approved') as review_count
    FROM products p
    LEFT JOIN categories c ON p.category_id = c.id
    LEFT JOIN brands b ON p.brand_id = b.id
    ${whereClause}
    ${havingClause ? havingClause : ''}
    ${orderBy}
    LIMIT ? OFFSET ?
  `;

  const products = await query(productsSql, [...params, ...havingParams, parseInt(limit, 10), offset]);

  if (products.length > 0) {
    const productIds = products.map(p => p.id);
    const productBadges = await query(
      `SELECT pb.product_id, bd.id, bd.name, bd.badge_text, bd.bg_color, bd.text_color, bd.icon
       FROM product_badges pb
       JOIN badges bd ON pb.badge_id = bd.id
       WHERE pb.product_id IN (${productIds.map(() => '?').join(',')}) AND bd.is_active = 1`,
      productIds
    );

    const badgesMap = {};
    for (const pb of productBadges) {
      if (!badgesMap[pb.product_id]) badgesMap[pb.product_id] = [];
      badgesMap[pb.product_id].push({
        id: pb.id,
        name: pb.name,
        badge_text: pb.badge_text,
        bg_color: pb.bg_color,
        text_color: pb.text_color,
        icon: pb.icon
      });
    }

    for (const p of products) {
      p.badges = badgesMap[p.id] || [];
    }
  }

  if (user && user.role === 'retailer') {
    for (const p of products) {
      try {
        const priceRes = await resolvePrice({ user, product: p, qty: 1 });
        p.reseller_price = priceRes.unit_price;
        p.moq = priceRes.moq;
      } catch (e) {}
    }
  }

  return {
    products,
    pagination: {
      total,
      page: parseInt(page, 10),
      limit: parseInt(limit, 10),
      pages: Math.ceil(total / limit)
    }
  };
}

async function revalidateAndWarmProductCache() {
  try {
    // 1. Invalidate product & homepage caches non-blockingly using SCAN
    await Promise.all([
      purgePattern('products_list:*'),
      purgePattern('products:*'),
      purgePattern('homepage:sections:*')
    ]);

    _cachedProductsTtl.expiresAt = 0;

    if (redisClient && redisClient.status === 'ready') {
      const ttl = await getProductsCacheTtl();

      // 2. Pre-warm homepage (limit 12), default guest catalog (limit 20), and admin catalog (limit 50) in parallel
      const homeParams = { page: 1, limit: 12, sort: 'created_at_desc' };
      const guestParams = { page: 1, limit: 20, sort: 'created_at_desc', is_active: 1 };
      const adminParams = { page: 1, limit: 50, sort: 'created_at_desc', status: 'all' };

      const [homeData, guestData, adminData] = await Promise.all([
        executeListProductsQuery(homeParams, null),
        executeListProductsQuery(guestParams, null),
        executeListProductsQuery(adminParams, { role: 'admin', id: 'admin' })
      ]);

      await Promise.all([
        redisClient.setex(getListProductsCacheKey(homeParams, null), ttl, JSON.stringify({ success: true, meta: { cached: false }, data: homeData })),
        redisClient.setex(getListProductsCacheKey(guestParams, null), ttl, JSON.stringify({ success: true, meta: { cached: false }, data: guestData })),
        redisClient.setex(getListProductsCacheKey(adminParams, { role: 'admin', id: 'admin' }), ttl, JSON.stringify({ success: true, meta: { cached: false }, data: adminData }))
      ]);

      console.log('[Cache] Product catalog cache invalidated and pre-warmed successfully in Redis');
    }

    // 3. Emit event with skipPurge so listeners don't wipe the freshly warmed keys
    const eventBus = require('../../events/bus');
    eventBus.emit('product.changed', { timestamp: Date.now(), skipPurge: true });

    // 4. Notify Next.js storefront to revalidate homepage/products (non-blocking)
    triggerFrontendProductRevalidation();
  } catch (err) {
    console.warn('[Cache] Error in revalidateAndWarmProductCache:', err.message);
  }
}

async function listProducts(req, res, next) {
  try {
    const isRetailer = req.user?.role === 'retailer';
    const isAdmin = req.user && ['admin', 'superadmin', 'inventory_manager'].includes(req.user.role);
    const cacheKey = getListProductsCacheKey(req.query, req.user);

    if (redisClient && redisClient.status === 'ready') {
      const cachedData = await redisClient.get(cacheKey);
      if (cachedData) {
        const parsedData = JSON.parse(cachedData);
        parsedData.meta = { cached: true };
        if (isRetailer || isAdmin) {
          res.set('Cache-Control', 'private, no-store');
        } else {
          res.set('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=300');
        }
        return res.json(parsedData);
      }
    }

    const data = await executeListProductsQuery(req.query, req.user);

    const responseObj = {
      success: true,
      meta: { cached: false },
      data
    };

    const ttl = await getProductsCacheTtl();

    if (redisClient && redisClient.status === 'ready') {
      await redisClient.setex(cacheKey, ttl, JSON.stringify(responseObj));
    }

    if (isRetailer || isAdmin) {
      res.set('Cache-Control', 'private, no-store');
    } else {
      res.set('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=300');
    }
    res.json(responseObj);
  } catch (error) {
    next(error);
  }
}

async function fetchBaseProductDetail(slugOrId) {
  const isNumericId = /^\d+$/.test(String(slugOrId));
  const whereCol = isNumericId ? 'p.id = ?' : 'p.slug = ?';

  const products = await query(
    `SELECT p.*, c.name as category_name, c.slug as category_slug, b.name as brand_name,
            (SELECT ROUND(AVG(rating),1) FROM product_reviews WHERE product_id = p.id AND status = 'approved') as avg_rating,
            (SELECT COUNT(*) FROM product_reviews WHERE product_id = p.id AND status = 'approved') as review_count
     FROM products p
     LEFT JOIN categories c ON p.category_id = c.id
     LEFT JOIN brands b ON p.brand_id = b.id
     WHERE ${whereCol} AND p.deleted_at IS NULL AND p.is_active = 1
     LIMIT 1`,
    [slugOrId]
  );

  if (products.length === 0) return null;

  const product = products[0];

  // Fetch all related datasets in parallel instead of sequentially
  const [images, variantRows, badges, moqRows, bulkRows] = await Promise.all([
    query('SELECT * FROM product_images WHERE product_id = ? ORDER BY is_primary DESC, sort_order ASC', [product.id]),
    query('SELECT * FROM product_variants WHERE product_id = ? ORDER BY id ASC', [product.id]),
    query(
      `SELECT bd.id, bd.name, bd.badge_text, bd.bg_color, bd.text_color, bd.icon
       FROM product_badges pb
       JOIN badges bd ON pb.badge_id = bd.id
       WHERE pb.product_id = ? AND bd.is_active = 1`,
      [product.id]
    ),
    query('SELECT variant_id, min_qty FROM product_moq WHERE product_id = ?', [product.id]),
    query(
      `SELECT * FROM product_bulk_pricing
       WHERE product_id = ? AND is_active = 1
       ORDER BY min_qty DESC, variant_id DESC`,
      [product.id]
    )
  ]);

  product.badges = badges || [];

  // Fetch ALL variant attributes in ONE batched query (eliminates N+1)
  const attrMap = {};
  if (variantRows.length > 0) {
    const varIds = variantRows.map(v => v.id);
    const attrRows = await query(
      `SELECT vav.variant_id, ag.name as \`group\`, av.value, av.display_name
       FROM variant_attribute_values vav
       JOIN attribute_values av ON vav.attribute_value_id = av.id
       JOIN attribute_groups ag ON av.group_id = ag.id
       WHERE vav.variant_id IN (${varIds.map(() => '?').join(',')})
       ORDER BY ag.id ASC`,
      varIds
    );
    for (const row of attrRows) {
      if (!attrMap[row.variant_id]) attrMap[row.variant_id] = [];
      attrMap[row.variant_id].push({
        group: row.group,
        value: row.value,
        display_name: row.display_name
      });
    }
  }

  const variants = variantRows.map(v => {
    const originalPrice = parseFloat(v.price);
    const retailSalePrice = parseFloat(v.sale_price || v.price);
    let unitPrice = retailSalePrice;
    let source = retailSalePrice < originalPrice ? 'sale_price' : 'base_price';
    let discountApplied = Math.max(0, originalPrice - retailSalePrice);

    const tier = findBestBulkTier(bulkRows, v.id, 'customer', 1);
    if (tier) {
      const tp = computeTierPrice(originalPrice, tier);
      if (tp) {
        unitPrice = tp.unit_price;
        discountApplied = tp.discount_applied;
        source = tp.source;
      }
    }

    return {
      ...v,
      attributes: attrMap[v.id] || [],
      resolved_price: unitPrice,
      original_price: originalPrice,
      discount_applied: discountApplied,
      pricing_source: source,
      moq: findBestMoq(moqRows, v.id, null)
    };
  });

  return { product, images, variants, _moqRows: moqRows, _bulkRows: bulkRows };
}

async function getProductBySlug(req, res, next) {
  try {
    const { slug } = req.params;
    const isRetailer = req.user && req.user.role === 'retailer';
    const cacheKey = `products:detail:${slug}`;

    let baseData = null;
    let servedFromCache = false;

    if (redisClient && redisClient.status === 'ready') {
      try {
        const cached = await redisClient.get(cacheKey);
        if (cached) {
          baseData = JSON.parse(cached);
          servedFromCache = true;
        }
      } catch (_) {}
    }

    if (!baseData) {
      baseData = await fetchBaseProductDetail(slug);
      if (!baseData) {
        return res.status(404).json({ success: false, message: 'Product not found' });
      }
      if (redisClient && redisClient.status === 'ready') {
        const ttl = TTL.PRODUCT_DETAIL || 600;
        redisClient.setex(cacheKey, ttl, JSON.stringify(baseData)).catch(() => {});
      }
    }

    // Clone minimal outer object so cached baseData is never mutated
    const product = { ...baseData.product };
    const images = baseData.images;
    let variants = baseData.variants;
    const moqRows = baseData._moqRows || [];
    const bulkRows = baseData._bulkRows || [];

    if (isRetailer) {
      if (Number(product.visible_to_resellers) === 0) {
        return res.status(404).json({ success: false, message: 'Product not found' });
      }

      // Fetch reseller profile & product discount ONCE (2 parallel queries instead of N*3)
      const [profileRows, customDiscRows] = await Promise.all([
        query('SELECT * FROM reseller_profiles WHERE user_id = ? AND status = "approved" LIMIT 1', [req.user.id]),
        query('SELECT * FROM reseller_product_discount WHERE reseller_id = ? AND product_id = ? LIMIT 1', [req.user.id, product.id])
      ]);

      const approvedProfile = profileRows.length > 0 ? profileRows[0] : null;
      const role = approvedProfile ? 'retailer' : 'customer';
      const customDiscount = customDiscRows.length > 0 ? customDiscRows[0] : null;
      const moqOverride = approvedProfile?.moq_override || null;

      const applyRetailerPricing = (orig, retailSale, varId) => {
        let unitPrice = retailSale;
        let source = retailSale < orig ? 'sale_price' : 'base_price';
        let discountApplied = Math.max(0, orig - retailSale);

        const tier = findBestBulkTier(bulkRows, varId, role, 1);
        if (tier) {
          const tp = computeTierPrice(orig, tier);
          if (tp) {
            return { ...tp, original_price: orig, moq: findBestMoq(moqRows, varId, moqOverride) };
          }
        }
        if (role === 'retailer') {
          if (customDiscount) {
            const val = parseFloat(customDiscount.discount_value);
            const discAmt = customDiscount.discount_type === 'percent' ? (orig * val) / 100 : val;
            unitPrice = Math.max(0, orig - discAmt);
            discountApplied = discAmt;
            source = 'reseller_product_discount';
          } else if (approvedProfile?.has_special_price && approvedProfile?.global_discount_type) {
            const val = parseFloat(approvedProfile.global_discount_value);
            const discAmt = approvedProfile.global_discount_type === 'percent' ? (orig * val) / 100 : val;
            unitPrice = Math.max(0, orig - discAmt);
            discountApplied = discAmt;
            source = 'reseller_global_discount';
          }
        }
        return {
          unit_price: unitPrice,
          original_price: orig,
          discount_applied: discountApplied,
          source,
          moq: findBestMoq(moqRows, varId, moqOverride)
        };
      };

      const prodPrice = applyRetailerPricing(
        parseFloat(product.base_price),
        parseFloat(product.sale_price || product.base_price),
        null
      );
      product.reseller_price = prodPrice.unit_price;
      product.moq = prodPrice.moq;

      variants = variants.map(v => {
        const vp = applyRetailerPricing(
          parseFloat(v.price),
          parseFloat(v.sale_price || v.price),
          v.id
        );
        return {
          ...v,
          resolved_price: vp.unit_price,
          original_price: vp.original_price,
          discount_applied: vp.discount_applied,
          pricing_source: vp.source,
          moq: vp.moq
        };
      });

      res.set('Cache-Control', 'private, no-store');
    } else {
      res.set('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=300');
    }

    res.json({
      success: true,
      meta: { cached: servedFromCache },
      data: {
        product,
        images,
        variants
      }
    });
  } catch (error) {
    next(error);
  }
}

async function createProduct(req, res, next) {
  try {
    const {
      category_id, brand_id, name, slug, short_desc, description, product_type = 'simple',
      base_price, sale_price, cost_price, sku, barcode, tax_class = 'standard', tax_rate = 18.00,
      hsn_code, weight_grams, length_cm, width_cm, height_cm, track_inventory = 1, stock_qty = 0,
      low_stock_threshold = 5, is_active = 1, is_featured = 0
    } = req.body;

    if (!name || !slug) {
      return res.status(400).json({ success: false, message: 'Name and slug are required' });
    }
    // base_price is required for simple products only (variable products set a listing price)
    if (product_type !== 'variable' && !base_price) {
      return res.status(400).json({ success: false, message: 'base_price is required for simple products' });
    }

    const result = await query(
      `INSERT INTO products
        (category_id, brand_id, name, slug, short_desc, description, product_type, base_price, sale_price, cost_price, sku, barcode, tax_class, tax_rate, hsn_code, weight_grams, length_cm, width_cm, height_cm, track_inventory, stock_qty, low_stock_threshold, is_active, is_featured)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        category_id || null, brand_id || null, name, slug, short_desc || null, description || null,
        product_type, base_price, sale_price || null, cost_price || null, sku || null, barcode || null,
        tax_class, tax_rate, hsn_code || null, weight_grams || null, length_cm || null, width_cm || null,
        height_cm || null, track_inventory ? 1 : 0, stock_qty || 0, low_stock_threshold || 5,
        is_active ? 1 : 0, is_featured ? 1 : 0
      ]
    );

    const productId = result.insertId;
    if (Array.isArray(req.body.badge_ids)) {
      for (const badgeId of req.body.badge_ids) {
        await query('INSERT IGNORE INTO product_badges (product_id, badge_id) VALUES (?, ?)', [productId, badgeId]);
      }
    }

    // Invalidate old cache and pre-warm fresh cache
    await revalidateAndWarmProductCache();

    res.status(201).json({ success: true, message: 'Product created successfully', data: { id: productId } });
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(400).json({ success: false, message: 'A product with this slug already exists. Please choose a unique slug.' });
    }
    next(error);
  }
}

async function updateProduct(req, res, next) {
  try {
    const { id } = req.params;
    const {
      category_id, brand_id, name, slug, short_desc, description, product_type,
      base_price, sale_price, cost_price, sku, barcode, tax_class, tax_rate,
      hsn_code, weight_grams, length_cm, width_cm, height_cm, track_inventory, stock_qty,
      low_stock_threshold, is_active, is_featured, badge_ids
    } = req.body;

    const n = (val) => val === '' ? null : val;

    await query(
      `UPDATE products SET
        category_id = COALESCE(?, category_id), brand_id = COALESCE(?, brand_id), name = COALESCE(?, name),
        slug = COALESCE(?, slug), short_desc = COALESCE(?, short_desc), description = COALESCE(?, description),
        product_type = COALESCE(?, product_type), base_price = COALESCE(?, base_price), sale_price = COALESCE(?, sale_price),
        cost_price = COALESCE(?, cost_price), sku = COALESCE(?, sku), barcode = COALESCE(?, barcode),
        tax_class = COALESCE(?, tax_class), tax_rate = COALESCE(?, tax_rate), hsn_code = COALESCE(?, hsn_code),
        weight_grams = COALESCE(?, weight_grams), length_cm = COALESCE(?, length_cm), width_cm = COALESCE(?, width_cm),
        height_cm = COALESCE(?, height_cm), track_inventory = COALESCE(?, track_inventory), stock_qty = COALESCE(?, stock_qty),
        low_stock_threshold = COALESCE(?, low_stock_threshold), is_active = COALESCE(?, is_active), is_featured = COALESCE(?, is_featured)
       WHERE id = ? AND deleted_at IS NULL`,
      [
        n(category_id), n(brand_id), name, slug, n(short_desc), n(description), product_type,
        n(base_price), n(sale_price), n(cost_price), n(sku), n(barcode), tax_class, n(tax_rate),
        n(hsn_code), n(weight_grams), n(length_cm), n(width_cm), n(height_cm), track_inventory, stock_qty,
        low_stock_threshold, is_active, is_featured, id
      ]
    );

    if (Array.isArray(badge_ids)) {
      await query('DELETE FROM product_badges WHERE product_id = ?', [id]);
      for (const badgeId of badge_ids) {
        await query('INSERT IGNORE INTO product_badges (product_id, badge_id) VALUES (?, ?)', [id, badgeId]);
      }
    }

    // Invalidate old cache and pre-warm fresh cache
    await revalidateAndWarmProductCache();

    res.json({ success: true, message: 'Product updated successfully' });
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(400).json({ success: false, message: 'A product with this slug already exists. Please choose a unique slug.' });
    }
    next(error);
  }
}

async function toggleProductStatus(req, res, next) {
  try {
    const { id } = req.params;
    const { is_active } = req.body || {};

    const [existing] = await query('SELECT id, is_active, name FROM products WHERE id = ? AND deleted_at IS NULL', [id]);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }

    const newStatus =
      is_active !== undefined
        ? (is_active === true || is_active === 1 || is_active === '1' || is_active === 'true' ? 1 : 0)
        : (existing.is_active ? 0 : 1);

    await query('UPDATE products SET is_active = ?, updated_at = NOW() WHERE id = ?', [newStatus, id]);

    // Invalidate old cache and pre-warm fresh cache
    await revalidateAndWarmProductCache();

    res.json({
      success: true,
      message: `Product "${existing.name}" status updated to ${newStatus === 1 ? 'Active' : 'Inactive'}`,
      data: { id: existing.id, is_active: newStatus }
    });
  } catch (error) {
    next(error);
  }
}

async function deleteProduct(req, res, next) {
  try {
    const { id } = req.params;
    await query('UPDATE products SET deleted_at = NOW() WHERE id = ?', [id]);

    // Invalidate old cache and pre-warm fresh cache
    await revalidateAndWarmProductCache();

    res.json({ success: true, message: 'Product deleted' });
  } catch (error) {
    next(error);
  }
}

async function uploadProductImage(req, res, next) {
  try {
    const { id } = req.params;
    const { url, alt_text, is_primary, sort_order } = req.body;

    let imageUrl = url;
    if (req.file) {
      const filename = `${Date.now()}-${req.file.originalname.replace(/\\s+/g, '_')}`;
      imageUrl = await StorageService.uploadToBunny(filename, req.file.buffer, req.file.mimetype);
    }

    if (!imageUrl) {
      return res.status(400).json({ success: false, message: 'Image URL or file required' });
    }

    if (is_primary) {
      await query('UPDATE product_images SET is_primary = 0 WHERE product_id = ?', [id]);
    }

    const result = await query(
      'INSERT INTO product_images (product_id, url, alt_text, sort_order, is_primary) VALUES (?, ?, ?, ?, ?)',
      [id, imageUrl, alt_text || null, sort_order || 0, is_primary ? 1 : 0]
    );

    await revalidateAndWarmProductCache();

    res.status(201).json({ success: true, message: 'Product image uploaded', data: { id: result.insertId, url: imageUrl } });
  } catch (error) {
    next(error);
  }
}

async function deleteProductImage(req, res, next) {
  try {
    const { id, imgId } = req.params;
    await query('DELETE FROM product_images WHERE id = ? AND product_id = ?', [imgId, id]);
    await revalidateAndWarmProductCache();
    res.json({ success: true, message: 'Image deleted' });
  } catch (error) {
    next(error);
  }
}

async function reorderProductImages(req, res, next) {
  try {
    const { id } = req.params;
    const { images } = req.body; // [{ id, sort_order, is_primary }]
    if (!Array.isArray(images)) {
      return res.status(400).json({ success: false, message: 'Images array required' });
    }

    for (const img of images) {
      await query(
        'UPDATE product_images SET sort_order = ?, is_primary = ? WHERE id = ? AND product_id = ?',
        [img.sort_order, img.is_primary ? 1 : 0, img.id, id]
      );
    }

    await revalidateAndWarmProductCache();

    res.json({ success: true, message: 'Images reordered' });
  } catch (error) {
    next(error);
  }
}

async function listVariants(req, res, next) {
  try {
    const { id } = req.params;
    const variantRows = await query('SELECT * FROM product_variants WHERE product_id = ? ORDER BY id ASC', [id]);
    const variants = await Promise.all(variantRows.map(async (v) => {
      const attrs = await query(
        `SELECT ag.name as \`group\`, av.value, av.display_name
         FROM variant_attribute_values vav
         JOIN attribute_values av ON vav.attribute_value_id = av.id
         JOIN attribute_groups ag ON av.group_id = ag.id
         WHERE vav.variant_id = ? ORDER BY ag.id ASC`,
        [v.id]
      );
      return { ...v, attributes: attrs };
    }));
    res.json({ success: true, data: { variants } });
  } catch (error) {
    next(error);
  }
}

async function createVariant(req, res, next) {
  try {
    const { id } = req.params;
    const { sku, barcode, price, sale_price, cost_price, stock_qty = 0, weight_grams, image, variant_label, attributes = [] } = req.body;
    if (!sku || !price) {
      return res.status(400).json({ success: false, message: 'SKU and price are required' });
    }

    const result = await query(
      `INSERT INTO product_variants (product_id, sku, variant_label, barcode, price, sale_price, cost_price, stock_qty, weight_grams, image)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, sku, variant_label || null, barcode || null, price, sale_price || null, cost_price || null, stock_qty, weight_grams || null, image || null]
    );
    const variantId = result.insertId;

    if (Array.isArray(attributes) && attributes.length > 0) {
      for (const attr of attributes) {
        const { group_name, value } = attr;
        if (!group_name || !value) continue;
        let [group] = await query('SELECT id FROM attribute_groups WHERE name = ?', [group_name]);
        if (!group) {
          const gr = await query('INSERT INTO attribute_groups (name, slug) VALUES (?, ?)', [group_name, group_name.toLowerCase()]);
          group = { id: gr.insertId };
        }
        let [av] = await query('SELECT id FROM attribute_values WHERE group_id = ? AND value = ?', [group.id, value]);
        if (!av) {
          const avr = await query('INSERT INTO attribute_values (group_id, value, display_name) VALUES (?, ?, ?)', [group.id, value, value]);
          av = { id: avr.insertId };
        }
        await query('INSERT IGNORE INTO variant_attribute_values (variant_id, attribute_value_id) VALUES (?, ?)', [variantId, av.id]);
      }
    }

    await revalidateAndWarmProductCache();

    res.status(201).json({ success: true, message: 'Variant created', data: { id: variantId } });
  } catch (error) {
    next(error);
  }
}

async function updateVariant(req, res, next) {
  try {
    const { id, varId } = req.params;
    const { sku, barcode, price, sale_price, cost_price, stock_qty, weight_grams, image, is_active, variant_label, attributes } = req.body;

    await query(
      `UPDATE product_variants SET sku = COALESCE(?, sku), variant_label = COALESCE(?, variant_label), barcode = COALESCE(?, barcode), price = COALESCE(?, price), sale_price = COALESCE(?, sale_price), cost_price = COALESCE(?, cost_price), stock_qty = COALESCE(?, stock_qty), weight_grams = COALESCE(?, weight_grams), image = COALESCE(?, image), is_active = COALESCE(?, is_active) WHERE id = ? AND product_id = ?`,
      [sku, variant_label, barcode, price, sale_price, cost_price, stock_qty, weight_grams, image, is_active, varId, id]
    );

    if (Array.isArray(attributes)) {
      await query('DELETE FROM variant_attribute_values WHERE variant_id = ?', [varId]);
      for (const attr of attributes) {
        const { group_name, value } = attr;
        if (!group_name || !value) continue;
        let [group] = await query('SELECT id FROM attribute_groups WHERE name = ?', [group_name]);
        if (!group) {
          const gr = await query('INSERT INTO attribute_groups (name, slug) VALUES (?, ?)', [group_name, group_name.toLowerCase()]);
          group = { id: gr.insertId };
        }
        let [av] = await query('SELECT id FROM attribute_values WHERE group_id = ? AND value = ?', [group.id, value]);
        if (!av) {
          const avr = await query('INSERT INTO attribute_values (group_id, value, display_name) VALUES (?, ?, ?)', [group.id, value, value]);
          av = { id: avr.insertId };
        }
        await query('INSERT IGNORE INTO variant_attribute_values (variant_id, attribute_value_id) VALUES (?, ?)', [varId, av.id]);
      }
    }

    await revalidateAndWarmProductCache();

    res.json({ success: true, message: 'Variant updated' });
  } catch (error) {
    next(error);
  }
}

async function deleteVariant(req, res, next) {
  try {
    const { id, varId } = req.params;
    await query('DELETE FROM variant_attribute_values WHERE variant_id = ?', [varId]);
    await query('DELETE FROM product_variants WHERE id = ? AND product_id = ?', [varId, id]);

    await revalidateAndWarmProductCache();

    res.json({ success: true, message: 'Variant deleted' });
  } catch (error) {
    next(error);
  }
}

async function getInventoryLog(req, res, next) {
  try {
    const { id } = req.params;
    const logs = await query(
      `SELECT il.*, u.name as performed_by_name
       FROM inventory_log il
       LEFT JOIN users u ON il.performed_by = u.id
       WHERE il.product_id = ?
       ORDER BY il.id DESC`,
      [id]
    );

    res.json({ success: true, data: { logs } });
  } catch (error) {
    next(error);
  }
}

async function adjustInventory(req, res, next) {
  try {
    const { id } = req.params;
    const { variant_id, movement, qty, change, note, reason } = req.body;

    const rawQty = qty !== undefined && qty !== null && qty !== 0 ? qty : (change !== undefined ? change : 0);
    const adjustmentQty = parseInt(rawQty, 10);
    if (isNaN(adjustmentQty) || adjustmentQty === 0) {
      return res.status(400).json({ success: false, message: 'Valid non-zero quantity is required' });
    }

    const resolvedMovement = movement || (adjustmentQty < 0 ? 'out' : 'in');
    const noteText = note || reason || null;

    let qtyBefore = 0;
    let qtyAfter = 0;

    if (variant_id) {
      const [variant] = await query('SELECT stock_qty FROM product_variants WHERE id = ? AND product_id = ?', [variant_id, id]);
      if (!variant) return res.status(404).json({ success: false, message: 'Variant not found' });
      qtyBefore = variant.stock_qty;
      qtyAfter = resolvedMovement === 'out' || resolvedMovement === 'reserved' ? qtyBefore - Math.abs(adjustmentQty) : qtyBefore + Math.abs(adjustmentQty);
      await query('UPDATE product_variants SET stock_qty = ? WHERE id = ?', [qtyAfter, variant_id]);
    } else {
      const [product] = await query('SELECT stock_qty FROM products WHERE id = ?', [id]);
      if (!product) return res.status(404).json({ success: false, message: 'Product not found' });
      qtyBefore = product.stock_qty;
      qtyAfter = resolvedMovement === 'out' || resolvedMovement === 'reserved' ? qtyBefore - Math.abs(adjustmentQty) : qtyBefore + Math.abs(adjustmentQty);
      await query('UPDATE products SET stock_qty = ? WHERE id = ?', [qtyAfter, id]);
    }

    const result = await query(
      `INSERT INTO inventory_log
        (product_id, variant_id, movement, qty, qty_before, qty_after, ref_type, note, performed_by)
       VALUES (?, ?, ?, ?, ?, ?, 'manual', ?, ?)`,
      [id, variant_id || null, resolvedMovement, Math.abs(adjustmentQty), qtyBefore, qtyAfter, noteText, req.user?.id || null]
    );

    const eventBus = require('../../events/bus');
    eventBus.emit('inventory.adjusted', {
      product_id: parseInt(id, 10),
      variant_id: variant_id ? parseInt(variant_id, 10) : null,
      qty_after: qtyAfter,
      movement: resolvedMovement
    });

    await revalidateAndWarmProductCache();

    res.json({
      success: true,
      message: 'Inventory adjusted successfully',
      data: {
        log_id: result.insertId,
        product_id: parseInt(id, 10),
        qty_before: qtyBefore,
        qty_after: qtyAfter
      }
    });
  } catch (error) {
    next(error);
  }
}

async function listLowStockProducts(req, res, next) {
  try {
    const products = await query(
      `SELECT p.id, p.name, p.sku, p.stock_qty, p.low_stock_threshold,
              (SELECT MAX(notified_at) FROM low_stock_alerts WHERE product_id = p.id) as last_alert
       FROM products p
       WHERE p.deleted_at IS NULL AND p.stock_qty <= p.low_stock_threshold
       ORDER BY p.stock_qty ASC`
    );

    res.json({ success: true, data: { products } });
  } catch (error) {
    next(error);
  }
}

async function exportProducts(req, res, next) {
  try {
    const products = await query('SELECT sku, name, slug, base_price, sale_price, cost_price, stock_qty, low_stock_threshold, is_active FROM products WHERE deleted_at IS NULL ORDER BY id ASC');
    let csv = 'sku,name,slug,base_price,sale_price,cost_price,stock_qty,low_stock_threshold,is_active\n';
    for (const p of (products || [])) {
      csv += `"${p.sku || ''}","${p.name || ''}","${p.slug || ''}",${p.base_price || 0},${p.sale_price || ''},${p.cost_price || ''},${p.stock_qty || 0},${p.low_stock_threshold || 5},${p.is_active}\n`;
    }
    res.header('Content-Type', 'text/csv');
    res.attachment('products_export.csv');
    res.send(csv);
  } catch (error) {
    next(error);
  }
}

async function importProducts(req, res, next) {
  try {
    const { csv_data } = req.body;
    if (!csv_data || typeof csv_data !== 'string') {
      return res.status(400).json({ success: false, message: 'CSV data string is required in body.' });
    }

    const lines = csv_data.split('\n').map(l => l.trim()).filter(l => l.length > 0);
    if (lines.length < 2) {
      return res.status(400).json({ success: false, message: 'CSV must contain a header row and at least one data row.' });
    }

    const headers = lines[0].split(',').map(h => h.replace(/^"|"$/g, '').trim().toLowerCase());
    const skuIdx = headers.indexOf('sku');
    const nameIdx = headers.indexOf('name');
    const slugIdx = headers.indexOf('slug');
    const priceIdx = headers.indexOf('base_price');
    const stockIdx = headers.indexOf('stock_qty');

    if (skuIdx === -1 || nameIdx === -1 || priceIdx === -1) {
      return res.status(400).json({ success: false, message: 'CSV must contain sku, name, and base_price columns.' });
    }

    let importedCount = 0;
    const errors = [];
    const eventBus = require('../../events/bus');

    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i].split(',').map(c => c.replace(/^"|"$/g, '').trim());
      const sku = cols[skuIdx];
      const name = cols[nameIdx];
      const base_price = parseFloat(cols[priceIdx]);
      const slug = slugIdx !== -1 && cols[slugIdx] ? cols[slugIdx] : (name ? name.toLowerCase().replace(/[^a-z0-9]+/g, '-') : `prod-${Date.now()}`);
      const stock_qty = stockIdx !== -1 && cols[stockIdx] ? parseInt(cols[stockIdx], 10) : 0;

      if (!sku || !name || isNaN(base_price)) {
        errors.push({ line: i + 1, error: 'Missing required sku, name, or invalid base_price' });
        continue;
      }

      await query(
        `INSERT INTO products (sku, name, slug, base_price, stock_qty, is_active)
         VALUES (?, ?, ?, ?, ?, 1)
         ON DUPLICATE KEY UPDATE name = VALUES(name), base_price = VALUES(base_price), stock_qty = VALUES(stock_qty)`,
        [sku, name, slug, base_price, stock_qty]
      );
      importedCount++;
    }

    // Invalidate & pre-warm once (revalidateAndWarmProductCache emits product.changed with skipPurge)
    await revalidateAndWarmProductCache();

    res.json({
      success: true,
      data: { imported_count: importedCount, errors },
      message: `Successfully imported/upserted ${importedCount} products.`
    });
  } catch (error) {
    next(error);
  }
}

module.exports = {
  listProducts,
  getProductBySlug,
  createProduct,
  updateProduct,
  deleteProduct,
  toggleProductStatus,
  revalidateAndWarmProductCache,
  uploadProductImage,
  deleteProductImage,
  reorderProductImages,
  listVariants,
  createVariant,
  updateVariant,
  deleteVariant,
  getInventoryLog,
  adjustInventory,
  listLowStockProducts,
  exportProducts,
  importProducts
};
