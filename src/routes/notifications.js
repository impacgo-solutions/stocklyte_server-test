'use strict';
const router = require('express').Router();
const { withTenant } = require('../utils/db');
const authenticate = require('../middleware/auth');
const checkSubscription = require('../middleware/checkSubscription');
const { ok, fail, PAGE_SIZES, wantsPagination } = require('../utils/response');
const { keysetPage, sendKeyset } = require('../utils/keyset');

router.use(authenticate, checkSubscription);

// GET /notifications
// Legacy (no page/limit): the newest 50, as before. With ?page=&limit= (and
// optional ?unread=true) it pages through the caller's whole inbox, and
// meta.unread is the exact unread count (not just within the loaded page).
router.get('/', async (req, res) => {
  const paged = wantsPagination(req.query);
  try {
    const result = await withTenant(req.user.tenant_schema, async (client) => {
      const where = `where n.user_id = $1${req.query.unread === 'true' ? ' and n.is_read = false' : ''}`;
      const baseSql = `select n.*,
                case when p.id is null then null
                  else jsonb_build_object('id', p.id, 'name', p.name, 'sku', p.sku, 'image_url', p.image_url)
                end as products,
                case when pr.id is null then null
                  else jsonb_build_object('id', pr.id, 'status', pr.status, 'quantity', pr.quantity,
                                           'current_target_location_id', pr.current_target_location_id,
                                           'source_location_id', pr.source_location_id)
                end as product_request,
                -- low_stock / out_of_stock alerts (migrations/035) name the
                -- warehouse so the app can open Request / Transfer pre-filled.
                case when lo.id is null then null
                  else jsonb_build_object('id', lo.id, 'name', lo.name)
                end as location
         from notifications n
         left join products p on p.id = n.related_product_id
         left join product_requests pr on pr.id = n.related_request_id
         left join locations lo on lo.id = n.related_location_id
         ${where}`;
      if (!paged) {
        // Legacy (older app builds): the newest 50, unchanged.
        const { rows } = await client.query(`${baseSql} order by n.created_at desc, n.id desc limit 50`, [req.user.id]);
        return { rows };
      }
      // ?cursor= / ?page= — see utils/keyset.js. The exact unread count is
      // returned with the first page only (the badge reads it from there).
      const page = await keysetPage(client, {
        baseSql,
        params: [req.user.id],
        countSql: `select count(*)::int as count from notifications n ${where}`,
        keys: [{ col: 'created_at', dir: 'desc', type: 'timestamptz' }, { col: 'id', dir: 'desc', type: 'uuid' }],
        sortId: `notifications:${req.query.unread === 'true' ? 'unread' : 'all'}`,
        query: req.query,
        sizes: PAGE_SIZES.default,
      });
      if (page.firstPage) {
        const { rows: u } = await client.query(
          'select count(*)::int as unread from notifications where user_id = $1 and is_read = false', [req.user.id]
        );
        page.meta.unread = u[0].unread;
      }
      return page;
    });
    if (!paged) return ok(res, result.rows);
    return sendKeyset(res, result);
  } catch (err) {
    return fail(res, err);
  }
});

// PUT /notifications/read-all  — must be defined BEFORE /:id/read to prevent
// Express matching the literal string "read-all" as an id parameter.
router.put('/read-all', async (req, res) => {
  try {
    await withTenant(req.user.tenant_schema, async (client) => {
      await client.query('update notifications set is_read = true where user_id = $1 and is_read = false', [req.user.id]);
    });
    return ok(res, { marked: true });
  } catch (err) {
    return fail(res, err);
  }
});

// PUT /notifications/:id/read
router.put('/:id/read', async (req, res) => {
  try {
    const marked = await withTenant(req.user.tenant_schema, async (client) => {
      const { rowCount } = await client.query('update notifications set is_read = true where id = $1 and user_id = $2', [req.params.id, req.user.id]);
      return rowCount;
    });
    if (!marked) return fail(res, 'Notification not found', 404);
    return ok(res, { marked: true });
  } catch (err) {
    return fail(res, err);
  }
});

module.exports = router;
