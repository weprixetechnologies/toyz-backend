const { query } = require('../../config/db');
const { evaluateOffers, validateCoupon, getActiveOffers } = require('../../utils/offerEngine');
const eventBus = require('../../events/bus');

async function validateCartOffers(req, res, next) {
  try {
    const { subtotal = 0, coupon_code } = req.body;
    const selectedOfferIds = Array.isArray(req.body.selected_offer_ids) ? req.body.selected_offer_ids : [];
    if (req.user?.role === 'retailer' && (coupon_code || selectedOfferIds.length > 0)) {
      return res.status(403).json({ success: false, message: 'Retailers cannot apply extra offers or coupons.' });
    }
    const evaluation = await evaluateOffers({
      subtotal: parseFloat(subtotal),
      userRole: req.user?.role || 'customer',
      couponCode: coupon_code || null,
      userId: req.user?.id || null,
      selectedOfferIds
    });

    res.json({ success: true, data: evaluation });
  } catch (error) {
    next(error);
  }
}

async function listOffers(req, res, next) {
  try {
    const isAdmin = req.user?.role === 'admin' || req.user?.role === 'superadmin';
    if (isAdmin) {
      const offers = await query('SELECT * FROM offers ORDER BY priority DESC, id DESC');
      return res.json({ success: true, data: { offers } });
    }
    const offers = await getActiveOffers();
    res.set('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=300');
    res.json({ success: true, data: { offers } });
  } catch (error) {
    next(error);
  }
}

async function getOfferById(req, res, next) {
  try {
    const { id } = req.params;
    const offers = await query('SELECT * FROM offers WHERE id = ?', [id]);
    if (offers.length === 0) return res.status(404).json({ success: false, message: 'Offer not found' });
    res.json({ success: true, data: { offer: offers[0] } });
  } catch (error) {
    next(error);
  }
}

async function createOffer(req, res, next) {
  try {
    const { name, description, offer_type, applies_to, min_cart_value, discount_type, discount_value, max_discount, priority, stackable, is_active } = req.body;
    if (!name || !offer_type) {
      return res.status(400).json({ success: false, message: 'Name and offer_type are required' });
    }

    const result = await query(
      `INSERT INTO offers (name, description, offer_type, applies_to, min_cart_value, discount_type, discount_value, max_discount, priority, stackable, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [name, description || null, offer_type, applies_to || 'cart', min_cart_value || 0, discount_type || null, discount_value || 0, max_discount || null, priority || 0, stackable ? 1 : 0, is_active !== undefined ? is_active : 1]
    );

    eventBus.emit('offer.changed', { id: result.insertId, action: 'create' });

    res.status(201).json({ success: true, message: 'Offer created', data: { id: result.insertId } });
  } catch (error) {
    next(error);
  }
}

async function updateOffer(req, res, next) {
  try {
    const { id } = req.params;
    const { name, description, offer_type, applies_to, min_cart_value, discount_type, discount_value, max_discount, priority, stackable, is_active } = req.body;

    await query(
      `UPDATE offers SET name = COALESCE(?, name), description = COALESCE(?, description), offer_type = COALESCE(?, offer_type), applies_to = COALESCE(?, applies_to), min_cart_value = COALESCE(?, min_cart_value), discount_type = COALESCE(?, discount_type), discount_value = COALESCE(?, discount_value), max_discount = COALESCE(?, max_discount), priority = COALESCE(?, priority), stackable = COALESCE(?, stackable), is_active = COALESCE(?, is_active) WHERE id = ?`,
      [name, description, offer_type, applies_to, min_cart_value, discount_type, discount_value, max_discount, priority, stackable, is_active, id]
    );

    eventBus.emit('offer.changed', { id, action: 'update' });

    res.json({ success: true, message: 'Offer updated' });
  } catch (error) {
    next(error);
  }
}

async function deleteOffer(req, res, next) {
  try {
    const { id } = req.params;
    await query('DELETE FROM offers WHERE id = ?', [id]);

    eventBus.emit('offer.changed', { id, action: 'delete' });

    res.json({ success: true, message: 'Offer deleted' });
  } catch (error) {
    next(error);
  }
}

// Normalize discount_type aliases so legacy UI payloads never hit MySQL ENUM truncation
function normalizeDiscountType(raw) {
  const val = String(raw || '').trim().toLowerCase();
  if (val === 'percent' || val === 'percentage' || val === '%') return 'percent';
  if (val === 'flat' || val === 'fixed' || val === 'amount') return 'flat';
  return null;
}

// Coupons Management
async function listCoupons(req, res, next) {
  try {
    const coupons = await query('SELECT * FROM coupons ORDER BY id DESC');
    res.json({ success: true, data: { coupons } });
  } catch (error) {
    next(error);
  }
}

async function createCoupon(req, res, next) {
  try {
    const {
      code,
      discount_type,
      discount_value,
      min_cart_value,
      min_order_amount,
      max_discount,
      max_uses,
      usage_limit,
      expires_at,
      is_active
    } = req.body || {};

    const cleanCode = String(code || '').trim().toUpperCase();
    const normalizedType = normalizeDiscountType(discount_type);
    const parsedValue = parseFloat(discount_value);

    if (!cleanCode || !discount_type || discount_value === undefined || discount_value === '') {
      return res.status(400).json({ success: false, message: 'Code, discount_type, and discount_value are required' });
    }
    if (!normalizedType) {
      return res.status(400).json({
        success: false,
        message: `Invalid discount_type '${discount_type}'. Use 'percent' or 'flat'.`
      });
    }
    if (!Number.isFinite(parsedValue) || parsedValue <= 0) {
      return res.status(400).json({ success: false, message: 'discount_value must be a positive number' });
    }
    if (normalizedType === 'percent' && parsedValue > 100) {
      return res.status(400).json({ success: false, message: 'Percentage discount cannot exceed 100%' });
    }

    const minCart = parseFloat(min_cart_value ?? min_order_amount ?? 0) || 0;
    const rawMaxUses = max_uses !== undefined ? max_uses : usage_limit;
    const parsedMaxUses =
      rawMaxUses !== undefined && rawMaxUses !== null && rawMaxUses !== ''
        ? parseInt(rawMaxUses, 10)
        : null;
    const activeVal =
      is_active === false || is_active === 0 || is_active === '0' ? 0 : 1;

    const result = await query(
      `INSERT INTO coupons (code, discount_type, discount_value, min_cart_value, max_discount, max_uses, expires_at, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [cleanCode, normalizedType, parsedValue, minCart, max_discount || null, parsedMaxUses, expires_at || null, activeVal]
    );

    res.status(201).json({ success: true, message: 'Coupon created', data: { id: result.insertId, code: cleanCode } });
  } catch (error) {
    if (error && error.code === 'ER_DUP_ENTRY') {
      return res.status(400).json({ success: false, message: 'A coupon with this code already exists.' });
    }
    next(error);
  }
}

async function updateCoupon(req, res, next) {
  try {
    const { id } = req.params;
    const {
      code,
      discount_type,
      discount_value,
      min_cart_value,
      min_order_amount,
      max_discount,
      max_uses,
      usage_limit,
      expires_at,
      is_active
    } = req.body || {};

    let normalizedType = null;
    if (discount_type !== undefined) {
      normalizedType = normalizeDiscountType(discount_type);
      if (!normalizedType) {
        return res.status(400).json({
          success: false,
          message: `Invalid discount_type '${discount_type}'. Use 'percent' or 'flat'.`
        });
      }
    }

    const minCart = min_cart_value !== undefined ? min_cart_value : min_order_amount;
    const rawMaxUses = max_uses !== undefined ? max_uses : usage_limit;

    await query(
      `UPDATE coupons SET
         code = COALESCE(?, code),
         discount_type = COALESCE(?, discount_type),
         discount_value = COALESCE(?, discount_value),
         min_cart_value = COALESCE(?, min_cart_value),
         max_discount = COALESCE(?, max_discount),
         max_uses = COALESCE(?, max_uses),
         expires_at = COALESCE(?, expires_at),
         is_active = COALESCE(?, is_active)
       WHERE id = ?`,
      [
        code ? String(code).trim().toUpperCase() : null,
        normalizedType,
        discount_value !== undefined ? discount_value : null,
        minCart !== undefined ? minCart : null,
        max_discount !== undefined ? max_discount : null,
        rawMaxUses !== undefined ? rawMaxUses : null,
        expires_at !== undefined ? (expires_at || null) : null,
        is_active !== undefined ? (is_active ? 1 : 0) : null,
        id
      ]
    );

    res.json({ success: true, message: 'Coupon updated' });
  } catch (error) {
    if (error && error.code === 'ER_DUP_ENTRY') {
      return res.status(400).json({ success: false, message: 'A coupon with this code already exists.' });
    }
    next(error);
  }
}

async function deleteCoupon(req, res, next) {
  try {
    const { id } = req.params;
    await query('DELETE FROM coupons WHERE id = ?', [id]);
    res.json({ success: true, message: 'Coupon deleted' });
  } catch (error) {
    next(error);
  }
}

async function bulkGenerateCoupons(req, res, next) {
  try {
    const {
      count = 10,
      prefix = 'PROMO',
      discount_type = 'percent',
      discount_value = 10,
      min_cart_value,
      min_order_amount,
      max_uses,
      usage_limit
    } = req.body || {};

    const normalizedType = normalizeDiscountType(discount_type);
    if (!normalizedType) {
      return res.status(400).json({
        success: false,
        message: `Invalid discount_type '${discount_type}'. Use 'percent' or 'flat'.`
      });
    }

    const totalCount = Math.min(500, Math.max(1, parseInt(count, 10) || 10));
    const minCart = parseFloat(min_cart_value ?? min_order_amount ?? 0) || 0;
    const rawLimit = max_uses !== undefined ? max_uses : usage_limit;
    const parsedMaxUses =
      rawLimit !== undefined && rawLimit !== null && rawLimit !== '' ? parseInt(rawLimit, 10) : 1;
    const cleanPrefix = String(prefix || 'PROMO').trim().toUpperCase();
    const parsedValue = parseFloat(discount_value);
    const generated = [];

    for (let i = 0; i < totalCount; i++) {
      const code = `${cleanPrefix}-${Math.floor(100000 + Math.random() * 900000)}`;
      await query(
        `INSERT INTO coupons (code, discount_type, discount_value, min_cart_value, max_uses)
         VALUES (?, ?, ?, ?, ?)`,
        [code, normalizedType, parsedValue, minCart, parsedMaxUses]
      );
      generated.push(code);
    }

    res.status(201).json({
      success: true,
      message: `Generated ${generated.length} unique coupons`,
      data: { coupons: generated }
    });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/v1/admin/coupons/check-and-fix
 * Diagnoses and safely repairs common coupon schema, data, and cache issues.
 */
async function checkAndFixCoupons(req, res, next) {
  try {
    const checks = [];
    let fixesApplied = 0;

    // 1. Ensure coupons table & discount_type ENUM('percent','flat') schema
    try {
      const cols = await query("SHOW COLUMNS FROM coupons LIKE 'discount_type'");
      const colType = cols && cols[0] ? String(cols[0].Type || '').toLowerCase() : '';
      if (!colType.includes("'percent'") || !colType.includes("'flat'")) {
        await query("ALTER TABLE coupons MODIFY COLUMN discount_type ENUM('percent','flat') NOT NULL");
        fixesApplied += 1;
        checks.push({
          name: 'discount_type Column Schema',
          status: 'fixed',
          detail: `Repaired column definition to ENUM('percent','flat') NOT NULL (was: ${colType || 'missing'}).`
        });
      } else {
        checks.push({
          name: 'discount_type Column Schema',
          status: 'ok',
          detail: `Column schema matches ENUM('percent','flat').`
        });
      }
    } catch (schemaErr) {
      checks.push({
        name: 'discount_type Column Schema',
        status: 'warning',
        detail: `Could not verify schema: ${schemaErr.message}`
      });
    }

    // 2. Fix any empty/corrupted discount_type rows
    try {
      const badRows = await query(
        "SELECT id, code, discount_type FROM coupons WHERE discount_type NOT IN ('percent', 'flat') OR discount_type IS NULL OR discount_type = ''"
      );
      if (badRows && badRows.length > 0) {
        let fixedRows = 0;
        for (const r of badRows) {
          const raw = String(r.discount_type || '').toLowerCase();
          const repaired = raw.includes('flat') || raw.includes('fix') ? 'flat' : 'percent';
          await query('UPDATE coupons SET discount_type = ? WHERE id = ?', [repaired, r.id]);
          fixedRows += 1;
        }
        fixesApplied += fixedRows;
        checks.push({
          name: 'Invalid discount_type Values',
          status: 'fixed',
          detail: `Normalized ${fixedRows} coupon row(s) with invalid/empty discount_type.`
        });
      } else {
        checks.push({
          name: 'Invalid discount_type Values',
          status: 'ok',
          detail: 'All coupon rows use valid discount_type values (percent / flat).'
        });
      }
    } catch (err) {
      checks.push({
        name: 'Invalid discount_type Values',
        status: 'warning',
        detail: err.message
      });
    }

    // 3. Normalize lowercase or whitespace-padded coupon codes
    try {
      const allCoupons = await query('SELECT id, code FROM coupons');
      const existingCodes = new Set((allCoupons || []).map((c) => c.code));
      let normalizedCount = 0;
      const skipped = [];

      for (const c of (allCoupons || [])) {
        const clean = String(c.code || '').trim().toUpperCase();
        if (clean && clean !== c.code) {
          if (!existingCodes.has(clean)) {
            await query('UPDATE coupons SET code = ? WHERE id = ?', [clean, c.id]);
            existingCodes.delete(c.code);
            existingCodes.add(clean);
            normalizedCount += 1;
          } else {
            skipped.push(c.code);
          }
        }
      }

      if (normalizedCount > 0) {
        fixesApplied += normalizedCount;
        checks.push({
          name: 'Coupon Code Formatting',
          status: 'fixed',
          detail: `Trimmed/uppercased ${normalizedCount} coupon code(s).${skipped.length ? ` Skipped duplicates: ${skipped.join(', ')}` : ''}`
        });
      } else if (skipped.length > 0) {
        checks.push({
          name: 'Coupon Code Formatting',
          status: 'warning',
          detail: `Skipped conflicting codes during uppercase normalization: ${skipped.join(', ')}.`
        });
      } else {
        checks.push({
          name: 'Coupon Code Formatting',
          status: 'ok',
          detail: 'All coupon codes are trimmed and uppercase.'
        });
      }
    } catch (err) {
      checks.push({ name: 'Coupon Code Formatting', status: 'warning', detail: err.message });
    }

    // 4. Disable expired coupons that are still marked active
    try {
      const expired = await query(
        'SELECT id FROM coupons WHERE is_active = 1 AND expires_at IS NOT NULL AND expires_at < NOW()'
      );
      if (expired && expired.length > 0) {
        await query(
          'UPDATE coupons SET is_active = 0 WHERE is_active = 1 AND expires_at IS NOT NULL AND expires_at < NOW()'
        );
        fixesApplied += expired.length;
        checks.push({
          name: 'Expired Active Coupons',
          status: 'fixed',
          detail: `Deactivated ${expired.length} expired coupon(s) that were still marked active.`
        });
      } else {
        checks.push({
          name: 'Expired Active Coupons',
          status: 'ok',
          detail: 'No expired coupons are marked active.'
        });
      }
    } catch (err) {
      checks.push({ name: 'Expired Active Coupons', status: 'warning', detail: err.message });
    }

    // 5. Detect invalid discount values (cannot guess replacement — warn admin)
    try {
      const badValues = await query(
        "SELECT id, code, discount_type, discount_value FROM coupons WHERE discount_value <= 0 OR (discount_type = 'percent' AND discount_value > 100)"
      );
      if (badValues && badValues.length > 0) {
        checks.push({
          name: 'Discount Value Bounds',
          status: 'warning',
          detail: `${badValues.length} coupon(s) have invalid discount values (<= 0 or > 100%): ${badValues.map((b) => b.code).join(', ')}.`
        });
      } else {
        checks.push({
          name: 'Discount Value Bounds',
          status: 'ok',
          detail: 'All coupon discount values are within valid bounds.'
        });
      }
    } catch (err) {
      checks.push({ name: 'Discount Value Bounds', status: 'warning', detail: err.message });
    }

    // 6. Flush stale offers/coupons cache in Redis
    try {
      eventBus.emit('offer.changed', { action: 'check_and_fix' });
      const redisClient = require('../../config/redis');
      if (redisClient && redisClient.status === 'ready') {
        const keys = await redisClient.keys('offers:*');
        if (keys && keys.length > 0) {
          await redisClient.del(...keys);
          fixesApplied += 1;
          checks.push({
            name: 'Offers Cache',
            status: 'fixed',
            detail: `Cleared ${keys.length} cached offers key(s) in Redis.`
          });
        } else {
          checks.push({
            name: 'Offers Cache',
            status: 'ok',
            detail: 'Redis offers cache is clean.'
          });
        }
      } else {
        checks.push({
          name: 'Offers Cache',
          status: 'ok',
          detail: 'Redis not connected; serving fresh database data.'
        });
      }
    } catch (err) {
      checks.push({ name: 'Offers Cache', status: 'warning', detail: err.message });
    }

    const hasWarning = checks.some((c) => c.status === 'warning');
    res.json({
      success: true,
      message:
        fixesApplied > 0
          ? `Found and fixed ${fixesApplied} issue(s).`
          : hasWarning
          ? 'Scan complete. Review warnings below.'
          : 'All coupon checks passed — no issues found.',
      data: {
        healthy: !hasWarning,
        fixes_applied: fixesApplied,
        checked_at: new Date().toISOString(),
        checks
      }
    });
  } catch (error) {
    next(error);
  }
}

module.exports = {
  validateCartOffers,
  listOffers,
  getOfferById,
  createOffer,
  updateOffer,
  deleteOffer,
  listCoupons,
  createCoupon,
  updateCoupon,
  deleteCoupon,
  bulkGenerateCoupons,
  checkAndFixCoupons
};
