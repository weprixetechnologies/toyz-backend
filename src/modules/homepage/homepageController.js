const { query } = require('../../config/db');
const { getOrSet, purgePattern } = require('../../cache/cacheAside');

const HOMEPAGE_CACHE_KEY = 'homepage:sections:public';
const HOMEPAGE_CACHE_TTL = 300; // 5 minutes

async function invalidateHomepageCache() {
  await purgePattern('homepage:sections:*');
}

class HomepageController {
  
  // PUBLIC (Redis-cached + single batched query for all section products)
  async getHomepageData(req, res, next) {
    try {
      const formattedSections = await getOrSet(HOMEPAGE_CACHE_KEY, HOMEPAGE_CACHE_TTL, async () => {
        const sections = await query(
          `SELECT * FROM homepage_sections WHERE is_active = 1 ORDER BY sort_order ASC, id ASC`
        );

        const parsedSections = sections.map(sec => ({
          ...sec,
          config_data: typeof sec.config_data === 'string' ? JSON.parse(sec.config_data) : sec.config_data
        }));

        const tagIds = [...new Set(
          parsedSections
            .filter(sec => sec.type === 'product_section' && sec.config_data?.tag_id)
            .map(sec => sec.config_data.tag_id)
        )];

        const productsByTag = {};
        if (tagIds.length > 0) {
          const rows = await query(
            `SELECT pt.tag_id, p.id, p.name, p.slug, p.base_price, p.sale_price, p.product_type, p.stock_qty,
                    c.name AS category_name,
                    (SELECT url FROM product_images WHERE product_id = p.id ORDER BY is_primary DESC, sort_order ASC LIMIT 1) AS primary_image,
                    (SELECT ROUND(AVG(rating),1) FROM product_reviews WHERE product_id = p.id AND status = 'approved') AS avg_rating,
                    (SELECT COUNT(*) FROM product_reviews WHERE product_id = p.id AND status = 'approved') AS review_count
             FROM product_section_tags pt
             JOIN products p ON pt.product_id = p.id
             LEFT JOIN categories c ON p.category_id = c.id
             WHERE pt.tag_id IN (${tagIds.map(() => '?').join(',')}) AND p.is_active = 1 AND p.deleted_at IS NULL
             ORDER BY p.id DESC`,
            tagIds
          );
          for (const row of rows) {
            const { tag_id, ...prod } = row;
            if (!productsByTag[tag_id]) productsByTag[tag_id] = [];
            productsByTag[tag_id].push(prod);
          }
        }

        return parsedSections.map(sec => {
          if (sec.type === 'product_section') {
            const tagId = sec.config_data?.tag_id;
            return { ...sec, products: tagId ? (productsByTag[tagId] || []) : [] };
          }
          return sec;
        });
      });

      res.set('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=300');
      res.json({ success: true, data: formattedSections });
    } catch (err) {
      next(err);
    }
  }

  // ADMIN
  async getAllSections(req, res, next) {
    try {
      const sections = await query(`SELECT * FROM homepage_sections ORDER BY sort_order ASC, id ASC`);
      
      const formattedSections = [];
      for (const sec of sections) {
        const baseSec = {
          ...sec,
          config_data: typeof sec.config_data === 'string' ? JSON.parse(sec.config_data) : sec.config_data
        };
        
        if (sec.type === 'product_section') {
          let products = [];
          if (baseSec.config_data && baseSec.config_data.tag_id) {
            products = await query(
              `SELECT p.id, p.name, (SELECT url FROM product_images WHERE product_id = p.id ORDER BY is_primary DESC LIMIT 1) AS primary_image
               FROM product_section_tags pt
               JOIN products p ON pt.product_id = p.id
               WHERE pt.tag_id = ? AND p.deleted_at IS NULL
               ORDER BY p.id DESC`,
               [baseSec.config_data.tag_id]
            );
            
            // Fetch tag info
            const tagInfo = await query(`SELECT name FROM section_tags WHERE id = ?`, [baseSec.config_data.tag_id]);
            if (tagInfo.length > 0) baseSec.tag_name = tagInfo[0].name;
          }
          baseSec.products = products;
        }
        
        formattedSections.push(baseSec);
      }

      res.json({ success: true, data: formattedSections });
    } catch (err) {
      next(err);
    }
  }

  async createSection(req, res, next) {
    try {
      const { type, title, subtitle, layout_style, config_data, sort_order, is_active, products } = req.body;
      const configJson = config_data ? JSON.stringify(config_data) : null;
      
      const result = await query(
        `INSERT INTO homepage_sections (type, title, subtitle, layout_style, config_data, sort_order, is_active) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [type, title || null, subtitle || null, layout_style || null, configJson, sort_order || 0, is_active === undefined ? 1 : is_active]
      );
      
      const sectionId = result.insertId;

      // No more homepage_section_products. Tag association is saved in configJson.
      
      await invalidateHomepageCache();
      res.json({ success: true, data: { id: sectionId } });
    } catch (err) {
      next(err);
    }
  }

  async updateSection(req, res, next) {
    try {
      const { id } = req.params;
      const { type, title, subtitle, layout_style, config_data, sort_order, is_active, products } = req.body;
      const configJson = config_data ? JSON.stringify(config_data) : null;
      
      await query(
        `UPDATE homepage_sections SET type=?, title=?, subtitle=?, layout_style=?, config_data=?, sort_order=?, is_active=? WHERE id=?`,
        [type, title || null, subtitle || null, layout_style || null, configJson, sort_order || 0, is_active === undefined ? 1 : is_active, id]
      );
      
      // No more homepage_section_products.
      
      await invalidateHomepageCache();
      res.json({ success: true });
    } catch (err) {
      next(err);
    }
  }

  async deleteSection(req, res, next) {
    try {
      const { id } = req.params;
      await query(`DELETE FROM homepage_sections WHERE id=?`, [id]);
      await invalidateHomepageCache();
      res.json({ success: true });
    } catch (err) {
      next(err);
    }
  }

  async reorderSections(req, res, next) {
    try {
      const { updates } = req.body;
      if (Array.isArray(updates)) {
        for (const u of updates) {
          await query(`UPDATE homepage_sections SET sort_order=? WHERE id=?`, [u.sort_order, u.id]);
        }
      }
      await invalidateHomepageCache();
      res.json({ success: true });
    } catch (err) {
      next(err);
    }
  }

}

module.exports = new HomepageController();
