'use strict';
const router = require('express').Router();
const { withTenant } = require('../utils/db');
const authenticate = require('../middleware/auth');
const checkSubscription = require('../middleware/checkSubscription');
const { requireRole } = require('../middleware/roleCheck');
const { ok, fail, PAGE_SIZES, likePattern, wantsPagination } = require('../utils/response');
const cache = require('../utils/cache');
const { cachedValue } = require('../middleware/cache');
const { listOrKeyset, sendListOrKeyset } = require('../utils/keyset');

router.use(authenticate, checkSubscription);

// Coordinates are optional (distance-based routing simply skips a location
// with none), but if given at all they must be valid numbers within the
// real-world lat/long range — a typo here would otherwise silently corrupt
// next_eligible_location()'s haversine distance ordering.
function validateCoordinates(latitude, longitude) {
  if (latitude !== undefined && latitude !== null && latitude !== '') {
    const lat = Number(latitude);
    if (Number.isNaN(lat) || lat < -90 || lat > 90) return 'latitude must be a number between -90 and 90';
  }
  if (longitude !== undefined && longitude !== null && longitude !== '') {
    const lng = Number(longitude);
    if (Number.isNaN(lng) || lng < -180 || lng > 180) return 'longitude must be a number between -180 and 180';
  }
  return null;
}

const LOCATION_SELECT = `
  select l.*, case when c.id is null then null else jsonb_build_object('id', c.id, 'name', c.name) end as clusters
  from locations l left join clusters c on c.id = l.cluster_id
`;

// GET /locations
// Full list unless page/limit/cursor is sent (see utils/keyset.js); ?search= on name.
router.get('/', async (req, res) => {
  try {
    const load = () => withTenant(req.user.tenant_schema, async (client) => {
      const params = [];
      let where = '';
      if (req.query.search) { params.push(likePattern(req.query.search)); where = `where l.name ilike $${params.length}`; }
      const from = `from locations l left join clusters c on c.id = l.cluster_id ${where}`;
      return listOrKeyset(client, req.query, {
        baseSql: `select l.*, case when c.id is null then null else jsonb_build_object('id', c.id, 'name', c.name) end as clusters ${from}`,
        params,
        countSql: `select count(*)::int as count ${from}`,
        keys: [{ col: 'name', dir: 'asc', type: 'text' }, { col: 'id', dir: 'asc', type: 'uuid' }],
        sortId: 'locations',
        sizes: PAGE_SIZES.dropdown,
      });
    });
    // Unpaged full list (what the app's dropdowns request) is cached in Redis
    // per tenant; paged requests always read PostgreSQL. See utils/cache.js.
    const result = wantsPagination(req.query)
      ? await load()
      : await cachedValue(req, res, { group: 'locations', resource: 'locations.list', params: req.query, ttl: cache.TTL.locations }, load);
    return sendListOrKeyset(res, result);
  } catch (err) {
    return fail(res, err.message);
  }
});

// GET /locations/:id
router.get('/:id', async (req, res) => {
  try {
    const location = await withTenant(req.user.tenant_schema, async (client) => {
      const { rows } = await client.query(`${LOCATION_SELECT} where l.id = $1`, [req.params.id]);
      return rows[0] || null;
    });
    if (!location) return fail(res, 'Location not found', 404);
    return ok(res, location);
  } catch (err) {
    return fail(res, err.message, 404);
  }
});

// POST /locations — admin only
router.post('/', requireRole('admin'), async (req, res) => {
  const { name, address, cluster_id, latitude, longitude } = req.body;
  if (!name) return fail(res, 'name is required');
  const coordError = validateCoordinates(latitude, longitude);
  if (coordError) return fail(res, coordError);
  try {
    const location = await withTenant(req.user.tenant_schema, req.user.id, async (client) => {
      await assertClusterExists(client, cluster_id);
      const { rows } = await client.query(
        'insert into locations (name, address, cluster_id, latitude, longitude) values ($1, $2, $3, $4, $5) returning *',
        [name, address || null, cluster_id || null, latitude ?? null, longitude ?? null]
      );
      return rows[0];
    });
    return ok(res, location, 201);
  } catch (err) {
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

// A referenced cluster must exist — a clean 400 instead of a raw FK /
// uuid-syntax error. null/undefined/'' (no cluster) is fine.
async function assertClusterExists(client, clusterId) {
  if (clusterId === undefined || clusterId === null || clusterId === '') return;
  const ok = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(clusterId))
    && (await client.query('select 1 from clusters where id = $1', [clusterId])).rowCount > 0;
  if (!ok) throw Object.assign(new Error('Cluster not found'), { status: 400 });
}

// PUT /locations/:id — admin only
router.put('/:id', requireRole('admin'), async (req, res) => {
  const { name, address, is_active, cluster_id, latitude, longitude } = req.body;
  const coordError = validateCoordinates(latitude, longitude);
  if (coordError) return fail(res, coordError);
  try {
    const location = await withTenant(req.user.tenant_schema, req.user.id, async (client) => {
      await assertClusterExists(client, cluster_id);
      const { rows } = await client.query(
        `update locations set
           name = coalesce($2, name),
           address = case when $3 then $9 else address end,
           is_active = coalesce($4, is_active),
           cluster_id = case when $5 then null else coalesce($6, cluster_id) end,
           latitude = case when $7 then $10::float8 else latitude end,
           longitude = case when $8 then $11::float8 else longitude end
         where id = $1 returning *`,
        [
          req.params.id,
          name ?? null,
          optionalText(address)[0],
          is_active === undefined ? null : (is_active === true || is_active === 'true'),
          cluster_id === null,
          cluster_id ?? null,
          optionalText(latitude)[0],
          optionalText(longitude)[0],
          optionalText(address)[1],
          optionalText(latitude)[1] === null ? null : Number(optionalText(latitude)[1]),
          optionalText(longitude)[1] === null ? null : Number(optionalText(longitude)[1]),
        ]
      );
      return rows[0] || null;
    });
    if (!location) return fail(res, 'Location not found', 404);
    return ok(res, location);
  } catch (err) {
    return fail(res, err.message);
  }
});

// DELETE /locations/:id — admin only
router.delete('/:id', requireRole('admin'), async (req, res) => {
  try {
    await withTenant(req.user.tenant_schema, req.user.id, async (client) => {
      const { rowCount } = await client.query('delete from locations where id = $1', [req.params.id]);
      if (!rowCount) throw Object.assign(new Error('Location not found'), { status: 404 });
    });
    return ok(res, { deleted: true });
  } catch (err) {
    // FK violation — stock rows still reference this location
    if (err.code === '23503') {
      return fail(res, 'Cannot delete location because it still has stock. Transfer or remove all stock first.', 409);
    }
    return fail(res, err.message, err.status || 400);
  }
});

module.exports = router;
