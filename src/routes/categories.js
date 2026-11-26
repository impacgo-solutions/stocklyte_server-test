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

// GET /categories[?search=&active=true&page=&limit=] — full list unless
// page/limit/cursor is sent (cursor pagination, see utils/keyset.js).
router.get('/', async (req, res) => {
  try {
    const load = () => withTenant(req.user.tenant_schema, async (client) => {
      const conditions = [];
      const params = [];
      if (req.query.search) { params.push(likePattern(req.query.search)); conditions.push(`c.name ilike $${params.length}`); }
      if (req.query.active === 'true') conditions.push('c.is_active = true');
      const from = `from categories c ${conditions.length ? `where ${conditions.join(' and ')}` : ''}`;
      return listOrKeyset(client, req.query, {
        baseSql: `select c.* ${from}`,
        params,
        countSql: `select count(*)::int as count ${from}`,
        keys: [{ col: 'name', dir: 'asc', type: 'text' }, { col: 'id', dir: 'asc', type: 'uuid' }],
        sortId: 'categories',
        sizes: PAGE_SIZES.dropdown,
      });
    });
    // Unpaged full list (what the app's dropdowns request) is cached in Redis
    // per tenant; paged requests always read PostgreSQL. See utils/cache.js.
    const result = wantsPagination(req.query)
      ? await load()
      : await cachedValue(req, res, { group: 'catalog', resource: 'categories.list', params: req.query, ttl: cache.TTL.catalog }, load);
    return sendListOrKeyset(res, result);
  } catch (err) {
    return fail(res, err.message);
  }
});

router.get('/:id', async (req, res) => {
  try {
    const category = await withTenant(req.user.tenant_schema, async (client) => {
      const { rows } = await client.query('select * from categories where id = $1', [req.params.id]);
      return rows[0] || null;
    });
    if (!category) return fail(res, 'Category not found', 404);
    return ok(res, category);
  } catch (err) {
    return fail(res, err.message, 404);
  }
});

router.post('/', requireRole('admin', 'manager'), async (req, res) => {
  const { name, icon, color, description, is_active } = req.body;
  if (!name) return fail(res, 'name is required');
  try {
    const category = await withTenant(req.user.tenant_schema, req.user.id, async (client) => {
      const { rows: dupe } = await client.query('select id from categories where lower(name) = lower($1)', [name]);
      if (dupe.length) throw Object.assign(new Error('A category with this name already exists'), { status: 409 });

      const { rows } = await client.query(
        'insert into categories (name, icon, color, description, is_active) values ($1, $2, $3, $4, $5) returning *',
        [name, icon || null, color || null, description || null, is_active === undefined ? true : (is_active === true || is_active === 'true')]
      );
      return rows[0];
    });
    return ok(res, category, 201);
  } catch (err) {
    // categories_name_lower_key (migrations/027) closes the race between the
    // duplicate check above and the insert.
    if (err.code === '23505') return fail(res, 'A category with this name already exists', 409);
    return fail(res, err.message, err.status || 400);
  }
});

router.put('/:id', requireRole('admin', 'manager'), async (req, res) => {
  const { name, icon, color, description, is_active } = req.body;
  // undefined = keep; null / '' = clear (description/icon are optional).
  const optionalText = (v) => (v === undefined ? [false, null] : [true, v === null || String(v).trim() === '' ? null : String(v).trim()]);
  try {
    const category = await withTenant(req.user.tenant_schema, req.user.id, async (client) => {
      if (name) {
        const { rows: dupe } = await client.query(
          'select id from categories where lower(name) = lower($1) and id <> $2',
          [name, req.params.id]
        );
        if (dupe.length) throw Object.assign(new Error('A category with this name already exists'), { status: 409 });
      }

      // is_active is tri-state (leave unchanged when omitted / set explicitly
      // otherwise), same convention as racks.capacity / products.is_active.
      const isActiveProvided = is_active !== undefined;

      const { rows } = await client.query(
        `update categories set
           name = coalesce($2, name),
           icon = case when $8 then $3 else icon end,
           color = coalesce($4, color),
           description = case when $9 then $5 else description end,
           is_active = case when $6 then $7 else is_active end
         where id = $1 returning *`,
        [
          req.params.id,
          name ?? null,
          optionalText(icon)[1],
          color ?? null,
          optionalText(description)[1],
          isActiveProvided,
          isActiveProvided ? (is_active === true || is_active === 'true') : null,
          optionalText(icon)[0],
          optionalText(description)[0],
        ]
      );
      return rows[0] || null;
    });
    if (!category) return fail(res, 'Category not found', 404);
    return ok(res, category);
  } catch (err) {
    if (err.code === '23505') return fail(res, 'A category with this name already exists', 409);
    return fail(res, err.message, err.status || 400);
  }
});

router.delete('/:id', requireRole('admin'), async (req, res) => {
  try {
    await withTenant(req.user.tenant_schema, req.user.id, async (client) => {
      const { rowCount } = await client.query('delete from categories where id = $1', [req.params.id]);
      if (!rowCount) throw Object.assign(new Error('Category not found'), { status: 404 });
    });
    return ok(res, { deleted: true });
  } catch (err) {
    // FK violation — products still reference this category
    if (err.code === '23503') {
      return fail(res, 'Cannot delete category because products are assigned to it. Re-assign or archive those products first.', 409);
    }
    return fail(res, err.message, err.status || 400);
  }
});

module.exports = router;
