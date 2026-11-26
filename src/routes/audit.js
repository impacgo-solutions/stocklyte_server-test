'use strict';
const router = require('express').Router();
const { withTenant, inOrder } = require('../utils/db');
const authenticate = require('../middleware/auth');
const checkSubscription = require('../middleware/checkSubscription');
const { requireRole } = require('../middleware/roleCheck');
const { fail, PAGE_SIZES } = require('../utils/response');
const { keysetPage, sendKeyset } = require('../utils/keyset');
const { resolveDateBounds } = require('../utils/dateRange');

router.use(authenticate, checkSubscription, requireRole('admin'));

// GET /audit?action=&table_name=&from_date=YYYY-MM-DD&to_date=YYYY-MM-DD&tz=330
// Paginated, admin only. from_date/to_date are calendar days in the caller's
// timezone (tz = minutes east of UTC) and the whole to_date day is included —
// it used to be compared as a bare timestamp (midnight UTC), excluding the end day.
router.get('/', async (req, res) => {
  const { action, table_name, from_date, to_date, tz } = req.query;

  try {
    const { page, enrichedRows } = await withTenant(req.user.tenant_schema, async (client) => {
      const conditions = [];
      const params = [];
      if (action) { params.push(action); conditions.push(`a.action = $${params.length}`); }
      if (table_name) { params.push(table_name); conditions.push(`a.table_name = $${params.length}`); }
      const { fromIso, toExclusiveIso } = resolveDateBounds({ from_date, to_date, tz });
      if (fromIso) { params.push(fromIso); conditions.push(`a.created_at >= $${params.length}`); }
      if (toExclusiveIso) { params.push(toExclusiveIso); conditions.push(`a.created_at < $${params.length}`); }
      const where = conditions.length ? `where ${conditions.join(' and ')}` : '';

      // ?cursor=<pagination.next_cursor> or legacy ?page= — see utils/keyset.js.
      const page = await keysetPage(client, {
        baseSql: `select a.*, case when u.id is null then null else jsonb_build_object('id', u.id, 'full_name', u.full_name, 'avatar_url', u.avatar_url, 'role', u.role) end as performed_by_profile
         from audit_log a
         left join admin_users u on u.id = a.performed_by
         ${where}`,
        params,
        countSql: `select count(*)::int as count from audit_log a ${where}`,
        keys: [{ col: 'created_at', dir: 'desc', type: 'timestamptz' }, { col: 'id', dir: 'desc', type: 'uuid' }],
        sortId: 'audit',
        query: req.query,
        sizes: PAGE_SIZES.default,
      });
      const rows = page.rows;

      // Enrich stock entries with product and location names (IDs are not useful to users)
      const stockEntries = rows.filter((e) => e.table_name === 'stock');
      let enrichedRows = rows;
      if (stockEntries.length > 0) {
        const productIds = [...new Set(stockEntries.flatMap((e) => [e.new_data?.product_id, e.old_data?.product_id].filter(Boolean)))];
        const locationIds = [...new Set(stockEntries.flatMap((e) => [e.new_data?.location_id, e.old_data?.location_id].filter(Boolean)))];

        const [{ rows: products }, { rows: locations }] = await inOrder(
          () => (productIds.length > 0 ? client.query('select id, name, sku from products where id = any($1)', [productIds]) : { rows: [] }),
          () => (locationIds.length > 0 ? client.query('select id, name from locations where id = any($1)', [locationIds]) : { rows: [] }),
        );
        const productMap = Object.fromEntries(products.map((p) => [p.id, p]));
        const locationMap = Object.fromEntries(locations.map((l) => [l.id, l]));

        enrichedRows = rows.map((e) => {
          if (e.table_name !== 'stock') return e;
          const productId = e.new_data?.product_id || e.old_data?.product_id;
          const locationId = e.new_data?.location_id || e.old_data?.location_id;
          return {
            ...e,
            resolved_product: productId ? productMap[productId] || null : null,
            resolved_location: locationId ? locationMap[locationId] || null : null,
          };
        });
      }

      return { page, enrichedRows };
    });

    return sendKeyset(res, { ...page, rows: enrichedRows });
  } catch (err) {
    return fail(res, err.message, err.status || 400);
  }
});

module.exports = router;
