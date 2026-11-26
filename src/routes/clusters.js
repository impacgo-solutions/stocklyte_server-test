'use strict';
const router = require('express').Router();
const { withTenant } = require('../utils/db');
const authenticate = require('../middleware/auth');
const checkSubscription = require('../middleware/checkSubscription');
const { requireRole } = require('../middleware/roleCheck');
const { ok, fail, PAGE_SIZES, wantsPagination } = require('../utils/response');
const cache = require('../utils/cache');
const { cachedValue } = require('../middleware/cache');
const { listOrKeyset, sendListOrKeyset } = require('../utils/keyset');

router.use(authenticate, checkSubscription);

// GET /clusters — includes each cluster's location count for the Manage
// Locations screen's cluster picker / summary.
router.get('/', async (req, res) => {
  try {
    // Full list unless page/limit/cursor is sent (see utils/keyset.js).
    const load = () => withTenant(req.user.tenant_schema, (client) =>
      listOrKeyset(client, req.query, {
        baseSql: `select c.*, coalesce(l.location_count, 0)::int as location_count
         from clusters c
         left join (select cluster_id, count(*) as location_count from locations where cluster_id is not null group by cluster_id) l
           on l.cluster_id = c.id`,
        countSql: 'select count(*)::int as count from clusters',
        keys: [{ col: 'name', dir: 'asc', type: 'text' }, { col: 'id', dir: 'asc', type: 'uuid' }],
        sortId: 'clusters',
        sizes: PAGE_SIZES.dropdown,
      })
    );
    // Unpaged full list (what the app's dropdowns request) is cached in Redis
    // per tenant; paged requests always read PostgreSQL. See utils/cache.js.
    const result = wantsPagination(req.query)
      ? await load()
      : await cachedValue(req, res, { group: 'locations', resource: 'clusters.list', params: req.query, ttl: cache.TTL.locations }, load);
    return sendListOrKeyset(res, result);
  } catch (err) {
    return fail(res, err.message);
  }
});

router.get('/:id', async (req, res) => {
  try {
    const cluster = await withTenant(req.user.tenant_schema, async (client) => {
      const { rows } = await client.query('select * from clusters where id = $1', [req.params.id]);
      return rows[0] || null;
    });
    if (!cluster) return fail(res, 'Cluster not found', 404);
    return ok(res, cluster);
  } catch (err) {
    return fail(res, err.message, 404);
  }
});

router.post('/', requireRole('admin', 'manager'), async (req, res) => {
  const { name, description } = req.body;
  if (!name) return fail(res, 'name is required');
  try {
    const cluster = await withTenant(req.user.tenant_schema, req.user.id, async (client) => {
      const { rows } = await client.query(
        'insert into clusters (name, description) values ($1, $2) returning *',
        [name, description || null]
      );
      return rows[0];
    });
    return ok(res, cluster, 201);
  } catch (err) {
    if (err.code === '23505') return fail(res, 'A cluster with this name already exists');
    return fail(res, err.message);
  }
});

// Optional field on PUT: undefined = leave unchanged; null / '' (after trim)
// = clear to NULL; anything else = set. Returns [provided, value].
function optionalText(v) {
  if (v === undefined) return [false, null];
  if (v === null) return [true, null];
  const t = String(v).trim();
  return [true, t === '' ? null : t];
}

router.put('/:id', requireRole('admin', 'manager'), async (req, res) => {
  const { name, description, is_active } = req.body;
  try {
    const cluster = await withTenant(req.user.tenant_schema, req.user.id, async (client) => {
      const { rows } = await client.query(
        `update clusters set
           name = coalesce($2, name),
           description = case when $5 then $3 else description end,
           is_active = coalesce($4, is_active)
         where id = $1 returning *`,
        [req.params.id, name ?? null, optionalText(description)[1], is_active === undefined ? null : (is_active === true || is_active === 'true'), optionalText(description)[0]]
      );
      return rows[0] || null;
    });
    if (!cluster) return fail(res, 'Cluster not found', 404);
    return ok(res, cluster);
  } catch (err) {
    return fail(res, err.message);
  }
});

router.delete('/:id', requireRole('admin'), async (req, res) => {
  try {
    await withTenant(req.user.tenant_schema, req.user.id, async (client) => {
      const { rows: assigned } = await client.query('select count(*)::int as n from locations where cluster_id = $1', [req.params.id]);
      if (assigned[0].n > 0) {
        throw Object.assign(new Error(`Cluster has ${assigned[0].n} warehouse${assigned[0].n === 1 ? '' : 's'} assigned; reassign them first`), { status: 409 });
      }
      const { rowCount } = await client.query('delete from clusters where id = $1', [req.params.id]);
      if (!rowCount) throw Object.assign(new Error('Cluster not found'), { status: 404 });
    });
    return ok(res, { deleted: true });
  } catch (err) {
    if (err.code === '23503') {
      return fail(res, 'Cannot delete cluster because locations are still assigned to it. Re-assign those locations first.', 409);
    }
    return fail(res, err.message, err.status || 400);
  }
});

module.exports = router;
