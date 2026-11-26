'use strict';
const router = require('express').Router();
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const { pool, withTenant, SCHEMA_NAME_RE } = require('../utils/db');
const { generateUniqueSchemaName, createTenantSchema } = require('../utils/tenantProvisioning');
const authenticate = require('../middleware/auth');
const { requireRole } = require('../middleware/roleCheck');
const { ok, fail, stripSensitive, stripSensitiveList, PAGE_SIZES, likePattern } = require('../utils/response');
const { listOrKeyset, sendListOrKeyset } = require('../utils/keyset');
const cache = require('../utils/cache');
const metrics = require('../utils/metrics');
const { invalidateSubscription } = require('../utils/subscription');
const { respondCached } = require('../middleware/cache');
const { normalizeEmail, assertEmailAvailable, registerLogin } = require('../utils/userAccounts');

// Only the platform super_admin (created once via supabase/create_admin.js) can reach these routes.
router.use(authenticate, requireRole('super_admin'));

const createLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many attempts, please try again later' }
});

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^[0-9+\-\s()]{7,20}$/;

function assertKnownSchema(schemaName) {
  if (!SCHEMA_NAME_RE.test(schemaName)) throw Object.assign(new Error('Invalid company'), { status: 400 });
}

// GET /admin/companies — every tenant, with a count of admins already provisioned so the
// admin app can prompt "Add Company Admin" for ones that don't have one yet, plus that
// tenant's first-created admin's name/email for the Admin Management table's ADMIN
// column. Each admin_users table lives inside its own tenant schema, so the primary
// admin is read with ONE `union all` statement across the listed companies' schemas
// (previously one transaction per company — an N+1).
// Pagination is opt-in (?page=&limit=, plus ?search= on name/schema); without it every
// company is returned as before.
router.get('/companies', async (req, res) => {
  const params = [];
  let where = '';
  if (req.query.search) {
    params.push(likePattern(req.query.search));
    where = `where c.name ilike $${params.length} or c.schema_name ilike $${params.length}`;
  }
  // Full list unless page/limit/cursor is sent (newest first; see utils/keyset.js).
  const result = await listOrKeyset(pool, req.query, {
    baseSql: `
    select c.*, coalesce(t.admin_count, 0)::int as admin_count,
           (c.trial_ends_at::date - current_date) as trial_days_left
    from public.companies c
    left join (
      select schema_name, count(*) as admin_count
      from public.tenant_user_index
      group by schema_name
    ) t on t.schema_name = c.schema_name
    ${where}`,
    params,
    countSql: `select count(*)::int as count from public.companies c ${where}`,
    keys: [{ col: 'created_at', dir: 'desc', type: 'timestamptz' }, { col: 'id', dir: 'desc', type: 'uuid' }],
    sortId: 'companies',
    sizes: PAGE_SIZES.default,
  });
  const { rows } = result;

  // Only schemas that really exist and have a valid name (identifiers can't be bound).
  const schemas = rows.map((c) => c.schema_name).filter((n) => SCHEMA_NAME_RE.test(n));
  const adminBySchema = {};
  if (schemas.length > 0) {
    const { rows: present } = await pool.query(
      `select n.nspname from pg_namespace n
       join pg_class t on t.relnamespace = n.oid and t.relname = 'admin_users' and t.relkind = 'r'
       where n.nspname = any($1)`,
      [schemas]
    );
    const parts = present.map(({ nspname }, i) =>
      `(select $${i + 1}::text as schema_name, full_name, email from "${nspname}".admin_users order by created_at limit 1)`
    );
    if (parts.length > 0) {
      try {
        const { rows: admins } = await pool.query(parts.join(' union all '), present.map((p) => p.nspname));
        for (const a of admins) adminBySchema[a.schema_name] = a;
      } catch (_) {
        // One broken tenant schema must not blank every row: fall back to the
        // per-schema lookup (bounded by the page) so only that tenant shows null.
        await Promise.all(present.map(async ({ nspname }) => {
          try {
            const { rows: a } = await pool.query(`select full_name, email from "${nspname}".admin_users order by created_at limit 1`);
            if (a[0]) adminBySchema[nspname] = a[0];
          } catch (_e) { /* leave null */ }
        }));
      }
    }
  }
  return sendListOrKeyset(res, result, (list) => list.map((company) => {
    const admin = adminBySchema[company.schema_name];
    return { ...company, admin_name: admin?.full_name || null, admin_email: admin?.email || null };
  }));
});

// POST /admin/companies { companyName } — provisions a brand new tenant schema (cloned
// from the `template` schema) and registers it. Does NOT create an admin yet — that's a
// separate call, matching the two-step onboarding flow.
router.post('/companies', createLimiter, async (req, res) => {
  const { companyName } = req.body;
  if (!companyName || !companyName.trim()) return fail(res, 'companyName is required');

  const schemaName = await generateUniqueSchemaName(pool, companyName.trim());

  try {
    await createTenantSchema(schemaName);
  } catch (err) {
    return fail(res, `Failed to provision company schema: ${err.message}`);
  }

  try {
    const { rows } = await pool.query(
      `insert into public.companies (name, schema_name, created_by) values ($1, $2, $3) returning *`,
      [companyName.trim(), schemaName, req.user.id]
    );
    await cache.invalidate(cache.PLATFORM, ['platform']);
    return ok(res, rows[0], 201);
  } catch (err) {
    // Schema was created but the registry row failed — drop the orphaned schema so a
    // retry with the same name doesn't collide.
    await pool.query(`drop schema if exists "${schemaName}" cascade`).catch(() => {});
    return fail(res, err.message);
  }
});

// GET /admin/companies/:schemaName/admins
router.get('/companies/:schemaName/admins', async (req, res) => {
  const { schemaName } = req.params;
  try {
    assertKnownSchema(schemaName);
  } catch (err) {
    return fail(res, err.message, err.status || 400);
  }
  const { rows: known } = await pool.query('select 1 from public.companies where schema_name = $1', [schemaName]);
  if (known.length === 0) return fail(res, 'Unknown company', 404);
  // Full list unless page/limit/cursor is sent (see utils/keyset.js).
  const result = await withTenant(schemaName, (client) =>
    listOrKeyset(client, req.query, {
      baseSql: 'select * from admin_users',
      countSql: 'select count(*)::int as count from admin_users',
      keys: [{ col: 'created_at', dir: 'asc', type: 'timestamptz' }, { col: 'id', dir: 'asc', type: 'uuid' }],
      sortId: `company_admins:${schemaName}`,
      sizes: PAGE_SIZES.employees,
    })
  );
  return sendListOrKeyset(res, result, stripSensitiveList);
});

// POST /admin/companies/:schemaName/admins — creates the Company Admin inside that
// tenant's own admin_users table.
router.post('/companies/:schemaName/admins', createLimiter, async (req, res) => {
  const { schemaName } = req.params;
  const { fullName, email, phone, password, confirmPassword } = req.body;

  try {
    assertKnownSchema(schemaName);
  } catch (err) {
    return fail(res, err.message, err.status || 400);
  }
  if (!fullName || !email || !phone || !password || !confirmPassword) {
    return fail(res, 'fullName, email, phone, password and confirmPassword are required');
  }
  if (password !== confirmPassword) return fail(res, 'Passwords do not match');
  if (password.length < 8) return fail(res, 'Password must be at least 8 characters');
  if (!EMAIL_RE.test(email)) return fail(res, 'A valid email address is required');
  if (!PHONE_RE.test(phone)) return fail(res, 'A valid phone number is required');

  const { rows: companyRows } = await pool.query('select 1 from public.companies where schema_name = $1', [schemaName]);
  if (companyRows.length === 0) return fail(res, 'Unknown company', 404);

  try {
    const normalizedEmail = normalizeEmail(email);
    await assertEmailAvailable(normalizedEmail);

    const userId = uuidv4();
    const passwordHash = await bcrypt.hash(password, 10);

    // User row and login entry commit together (same transaction) or not at all.
    const adminProfile = await withTenant(schemaName, async (client) => {
      const { rows } = await client.query(
        `insert into admin_users (id, email, full_name, phone, role, password_hash)
         values ($1, $2, $3, $4, 'admin', $5) returning *`,
        [userId, normalizedEmail, fullName, phone, passwordHash]
      );
      await registerLogin(client, { userId, schemaName, email: normalizedEmail });
      return rows[0];
    });

    await cache.invalidate(cache.PLATFORM, ['platform']);
    return ok(res, stripSensitive(adminProfile), 201);
  } catch (err) {
    return fail(res, err);
  }
});

const SUBSCRIPTION_STATUSES = ['trialing', 'active', 'expired', 'cancelled'];

// PATCH /admin/companies/:schemaName/subscription { subscription_status?, trial_ends_at? }
// Manual resume/adjust lever for the platform team — there is no payment gateway
// integrated yet, so once a tenant's 15-day trial expires and they've paid outside the
// app, a super_admin calls this to flip them back to 'active' (or extend the trial).
router.patch('/companies/:schemaName/subscription', async (req, res) => {
  const { schemaName } = req.params;
  const { subscription_status, trial_ends_at } = req.body;

  try {
    assertKnownSchema(schemaName);
  } catch (err) {
    return fail(res, err.message, err.status || 400);
  }
  if (subscription_status && !SUBSCRIPTION_STATUSES.includes(subscription_status)) {
    return fail(res, `subscription_status must be one of: ${SUBSCRIPTION_STATUSES.join(', ')}`);
  }
  if (trial_ends_at && Number.isNaN(Date.parse(trial_ends_at))) {
    return fail(res, 'trial_ends_at must be a valid date');
  }

  const fields = [];
  const values = [];
  if (subscription_status) {
    values.push(subscription_status);
    fields.push(`subscription_status = $${values.length}`);
  }
  if (trial_ends_at) {
    values.push(trial_ends_at);
    fields.push(`trial_ends_at = $${values.length}`);
  }
  if (fields.length === 0) return fail(res, 'subscription_status or trial_ends_at is required');

  values.push(schemaName);
  const { rows } = await pool.query(
    `update public.companies set ${fields.join(', ')} where schema_name = $${values.length} returning *`,
    values
  );
  if (rows.length === 0) return fail(res, 'Unknown company', 404);
  await invalidateSubscription(schemaName); // applies immediately, not after the 60 s cache TTL
  return ok(res, rows[0]);
});

// POST /admin/companies/:schemaName/extend-trial { days }
// Grants `days` more from whichever is later — now, or the current trial_ends_at — so an
// already-lapsed trial gets `days` from today while a still-running one gets `days` added
// on top rather than wasted. Always puts the tenant back into 'trialing' and clears
// trial_expiry_notified_at so the reminder/expired cron can fire again for the new window.
router.post('/companies/:schemaName/extend-trial', createLimiter, async (req, res) => {
  const { schemaName } = req.params;
  const { days } = req.body;

  try {
    assertKnownSchema(schemaName);
  } catch (err) {
    return fail(res, err.message, err.status || 400);
  }

  const parsedDays = Number(days);
  if (!Number.isInteger(parsedDays) || parsedDays < 1 || parsedDays > 365) {
    return fail(res, 'days must be an integer between 1 and 365');
  }

  const { rows } = await pool.query(
    `update public.companies
     set subscription_status = 'trialing',
         trial_ends_at = greatest(now(), trial_ends_at) + ($1 || ' days')::interval,
         trial_expiry_notified_at = null
     where schema_name = $2
     returning *, (trial_ends_at::date - current_date) as trial_days_left`,
    [parsedDays, schemaName]
  );
  if (rows.length === 0) return fail(res, 'Unknown company', 404);
  await invalidateSubscription(schemaName); // applies immediately, not after the 60 s cache TTL
  return ok(res, rows[0]);
});

// POST /admin/companies/:schemaName/suspend — manual kill switch (e.g. abuse, non-payment
// outside the trial window). `isExpired()` already treats 'cancelled' like an expired
// trial, so checkSubscription blocks the tenant on its very next request.
router.post('/companies/:schemaName/suspend', createLimiter, async (req, res) => {
  const { schemaName } = req.params;
  try {
    assertKnownSchema(schemaName);
  } catch (err) {
    return fail(res, err.message, err.status || 400);
  }

  const { rows } = await pool.query(
    `update public.companies
     set subscription_status = 'cancelled'
     where schema_name = $1
     returning *, (trial_ends_at::date - current_date) as trial_days_left`,
    [schemaName]
  );
  if (rows.length === 0) return fail(res, 'Unknown company', 404);
  await invalidateSubscription(schemaName); // applies immediately, not after the 60 s cache TTL
  return ok(res, rows[0]);
});

// POST /admin/companies/:schemaName/reactivate — restores full (non-trial) access, e.g.
// after a suspended tenant resolves payment/abuse outside the app.
router.post('/companies/:schemaName/reactivate', createLimiter, async (req, res) => {
  const { schemaName } = req.params;
  try {
    assertKnownSchema(schemaName);
  } catch (err) {
    return fail(res, err.message, err.status || 400);
  }

  const { rows } = await pool.query(
    `update public.companies
     set subscription_status = 'active',
         trial_expiry_notified_at = null
     where schema_name = $1
     returning *, (trial_ends_at::date - current_date) as trial_days_left`,
    [schemaName]
  );
  if (rows.length === 0) return fail(res, 'Unknown company', 404);
  await invalidateSubscription(schemaName); // applies immediately, not after the 60 s cache TTL
  return ok(res, rows[0]);
});

// GET /admin/dashboard/stats — live company/trial health summary for the admin Dashboard.
// GET /admin/cache/stats — Redis cache metrics for monitoring (super admin
// only): hits / misses / hit ratio, bypasses (Redis off or down), errors,
// breaker state, invalidations, average hit / miss time, Redis memory, TTLs.
// Counters are per API process (since its start). No keys, values or
// connection details are exposed.
router.get('/cache/stats', async (_req, res) => ok(res, await cache.stats()));

// GET /admin/exports/stats — background export monitoring (super admin):
// jobs by status, average processing / queue-wait time, records and bytes
// produced, failures, last 24 h and all time. Worker memory / CPU are logged
// by the worker process itself ("worker metrics" lines).
async function exportStats() {
  const { rows: [s] } = await pool.query(`
    select count(*)::int as total,
           count(*) filter (where status = 'queued')::int as queued,
           count(*) filter (where status = 'processing')::int as running,
           count(*) filter (where status = 'completed')::int as completed,
           count(*) filter (where status = 'failed')::int as failed,
           count(*) filter (where status = 'cancelled')::int as cancelled,
           count(*) filter (where status = 'expired')::int as expired,
           count(*) filter (where created_at > now() - interval '24 hours')::int as last_24h,
           round(avg(extract(epoch from completed_at - started_at)) filter (where status = 'completed')::numeric, 2) as avg_processing_s,
           round(avg(extract(epoch from started_at - created_at)) filter (where started_at is not null)::numeric, 2) as avg_queue_wait_s,
           coalesce(sum(processed_records) filter (where status in ('completed', 'expired')), 0)::bigint as records_exported,
           coalesce(sum(file_size) filter (where status = 'completed'), 0)::bigint as bytes_stored,
           max(file_size) as largest_file_bytes
    from public.export_jobs`);
  return s;
}
router.get('/exports/stats', async (_req, res) => ok(res, await exportStats()));

// GET /admin/metrics — one monitoring snapshot (PERFORMANCE.txt component 12):
// API latency per route (p50/p95/p99, 4xx/5xx), pagination + dashboard
// timings, PostgreSQL query latency, slow queries (SQL text only, schema names
// masked, never parameter values), pool usage and connection-wait time,
// event-loop delay, Redis hit/miss, background export jobs. Counters are per
// API process since start. Super admin only (router.use above).
router.get('/metrics', async (_req, res) => {
  const [cacheStats, exportsStats] = await Promise.all([
    cache.stats().catch((e) => ({ error: e.message })),
    exportStats().catch(() => null), // table may not exist before migration 039
  ]);
  return ok(res, { ...metrics.snapshot(), cache: cacheStats, exports: exportsStats });
});

// Cached 60 s (platform scope — super admin only, enforced by router.use
// above before the cache is read); invalidated on company / subscription changes.
router.get('/dashboard/stats', async (req, res) => respondCached(req, res,
  { tenant: cache.PLATFORM, group: 'platform', resource: 'admin.dashboard.stats', ttl: cache.TTL.platform },
  async () => {
  const { rows: [totals] } = await pool.query(`
    select
      count(*)::int as total,
      count(*) filter (where subscription_status = 'trialing')::int as trialing,
      count(*) filter (where subscription_status = 'active')::int as active,
      count(*) filter (where subscription_status = 'expired')::int as expired,
      count(*) filter (where subscription_status = 'cancelled')::int as cancelled,
      count(*) filter (
        where subscription_status = 'trialing'
          and trial_ends_at is not null
          and trial_ends_at between now() and now() + interval '3 days'
      )::int as expiring_soon
    from public.companies
  `);

  const { rows: recent } = await pool.query(`
    select id, name, schema_name, subscription_status, trial_ends_at, created_at
    from public.companies
    order by created_at desc, id desc
    limit 5
  `);

  return { ...totals, recent };
}));

module.exports = router;
