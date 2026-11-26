'use strict';
// End-to-end Redis cache test: the real API (src/index.js) + a real
// PostgreSQL TEST database with 1 lakh products, and Redis either:
//   * CACHE_TEST_REDIS_URL=redis://host:port  -> a real Redis server, or
//   * unset                                   -> ioredis-mock (in-process).
// Counts the actual PostgreSQL queries each request runs and times cache
// misses vs hits.
//
//   CACHE_TEST_DATABASE_URL=postgres://postgres@localhost:55432/stocklyte_pagtest \
//   node --test --test-force-exit test/cache.integration.test.js
//
// SAFETY: refuses database names without "test"; creates / drops only its own
// cachetest_a / cachetest_b schemas and their public rows.
const test = require('node:test');
const assert = require('node:assert/strict');
const { seedTenant } = require('./helpers/seed');

const DB_URL = process.env.CACHE_TEST_DATABASE_URL;
const SKIP = !DB_URL ? 'CACHE_TEST_DATABASE_URL not set' : false;
const N_PRODUCTS = Number(process.env.CACHE_TEST_PRODUCTS) || 100000;
const PORT = 41000 + Math.floor(Math.random() * 900);
const BASE = `http://127.0.0.1:${PORT}/api/v1`;
const A = 'cachetest_a';
const B = 'cachetest_b';
const REAL_REDIS = process.env.CACHE_TEST_REDIS_URL || null;

let pool;
let dbQueries = 0; // every statement the API sends to PostgreSQL (excl. txn plumbing)

if (DB_URL) {
  if (!/test/i.test(new URL(DB_URL).pathname)) throw new Error('Refusing: database name must contain "test"');
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, PGSSL: 'disable', PORT: String(PORT), NODE_ENV: 'test', DISABLE_TRIAL_CRON: 'true',
    JWT_SECRET: 'cache-test-secret', JWT_REFRESH_SECRET: 'cache-test-refresh',
    SUPABASE_URL: 'http://127.0.0.1:1', SUPABASE_SERVICE_ROLE_KEY: 'x', SUPABASE_ANON_KEY: 'x',
    RATE_LIMIT_MAX: '1000000', REDIS_URL: REAL_REDIS || 'redis://mock:6379', REDIS_BREAKER_MS: '300',
  });
  // Count queries at the driver level (covers pool.query and pooled clients).
  const pg = require('pg');
  const orig = pg.Client.prototype.query;
  pg.Client.prototype.query = function (text, ...rest) {
    const sql = typeof text === 'string' ? text : (text && text.text) || '';
    if (!/^\s*(BEGIN|COMMIT|ROLLBACK|select set_config)/i.test(sql)) dbQueries++;
    return orig.call(this, text, ...rest);
  };
}

async function call(path, token, { method = 'GET', body } = {}) {
  const before = dbQueries;
  const t0 = performance.now();
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  return { status: res.status, cache: res.headers.get('x-cache'), json, ms: performance.now() - t0, queries: dbQueries - before };
}

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

test('Redis cache end-to-end', { skip: SKIP, timeout: 3600000 }, async (t) => {
  const { Pool } = require('pg');
  pool = new Pool({ connectionString: DB_URL });
  const { createTenantSchema } = require('../src/utils/tenantProvisioning');
  const { signAccessToken } = require('../src/utils/jwt');
  const cache = require('../src/utils/cache');

  for (const s of [A, B]) {
    await pool.query(`drop schema if exists ${s} cascade`);
    await pool.query('delete from public.tenant_user_index where schema_name = $1', [s]);
    await pool.query('delete from public.companies where schema_name = $1', [s]);
    await createTenantSchema(s);
    await pool.query(`insert into public.companies (name, schema_name, subscription_status) values ($1, $1, 'active')`, [s]);
  }
  const client = await pool.connect();
  const ids = {};
  try {
    ids[A] = await seedTenant(client, A, { products: N_PRODUCTS, tx: Math.round(N_PRODUCTS * 1.2), audit: 1000, users: 20 });
    ids[B] = await seedTenant(client, B, { products: 50, tx: 40, audit: 20, users: 3 });
  } finally { client.release(); }

  const tok = {
    admin: signAccessToken({ sub: ids[A].adminId, role: 'admin', tenant_schema: A }),
    manager: signAccessToken({ sub: ids[A].managerId, role: 'manager', tenant_schema: A, location_id: ids[A].locs[0] }),
    adminB: signAccessToken({ sub: ids[B].adminId, role: 'admin', tenant_schema: B }),
    superAdmin: signAccessToken({ sub: '00000000-0000-0000-0000-00000000aaaa', role: 'super_admin' }),
  };

  require('../src/index');
  let mock = null;
  if (!REAL_REDIS) {
    const RedisMock = require('ioredis-mock');
    mock = new RedisMock();
    mock.status = 'ready';
    await mock.flushall();
    cache._setClient(mock, { resetBreaker: true });
  } else {
    for (let i = 0; i < 50 && !(await cache.stats()).connected; i++) await new Promise((r) => setTimeout(r, 100));
  }
  for (let i = 0; i < 50; i++) { try { await fetch(`http://127.0.0.1:${PORT}/health`); break; } catch (_) { await new Promise((r) => setTimeout(r, 100)); } }
  t.diagnostic(`redis: ${REAL_REDIS ? 'REAL server' : 'ioredis-mock (in-process)'}; ${N_PRODUCTS} products`);
  const perf = [];

  await t.test('dashboard summary: miss then hit; a hit runs ZERO PostgreSQL queries', async () => {
    const miss = await call('/reports/summary', tok.admin);
    const hit = await call('/reports/summary', tok.admin);
    assert.equal(miss.status, 200);
    assert.deepEqual([miss.cache, hit.cache], ['MISS', 'HIT']);
    assert.deepEqual(hit.json, miss.json, 'identical response body');
    assert.ok(miss.queries >= 5, `miss ran ${miss.queries} queries`);
    assert.equal(hit.queries, 0, 'hit: subscription check + summary both served from Redis');
  });

  await t.test('performance: response time and DB queries, no cache vs cache hit', async () => {
    const endpoints = [
      '/reports/summary', '/predictions/summary', '/transactions/summary', '/reports/by-location',
      '/reports/by-category', '/categories', '/locations',
    ];
    for (const ep of endpoints) {
      const off = [];
      const offQ = [];
      process.env.CACHE_DISABLED = 'true';
      for (let i = 0; i < 5; i++) { const r = await call(ep, tok.admin); off.push(r.ms); offQ.push(r.queries); }
      delete process.env.CACHE_DISABLED;
      await call(ep, tok.admin); // warm
      const on = [];
      const onQ = [];
      for (let i = 0; i < 5; i++) { const r = await call(ep, tok.admin); assert.equal(r.cache, 'HIT', ep); on.push(r.ms); onQ.push(r.queries); }
      perf.push({ endpoint: ep, no_cache_ms: Math.round(median(off)), hit_ms: Number(median(on).toFixed(1)), db_queries_no_cache: median(offQ), db_queries_hit: median(onQ) });
    }
    t.diagnostic(`PERF ${JSON.stringify(perf)}`);
  });

  await t.test('a successful stock write invalidates inventory summaries before the response (read-your-writes)', async () => {
    const before = (await call('/reports/summary', tok.admin)).json.data;
    const p = (await pool.query(`select id from ${A}.products where is_active order by name limit 1`)).rows[0].id;
    const w = await call('/stock/in', tok.admin, { method: 'POST', body: { product_id: p, location_id: ids[A].locs[0], quantity: 7 } });
    assert.ok(w.status < 300, JSON.stringify(w.json));
    const after = await call('/reports/summary', tok.admin);
    assert.equal(after.cache, 'MISS', 'invalidated');
    assert.equal(Number(after.json.data.total_stock) - Number(before.total_stock), 7, 'fresh totals immediately');
    assert.equal((await call('/reports/summary', tok.admin)).cache, 'HIT');
  });

  await t.test('a failed / rolled-back write does NOT invalidate', async () => {
    await call('/reports/summary', tok.admin);
    const p = (await pool.query(`select id from ${A}.products order by name limit 1`)).rows[0].id;
    const bad = await call('/stock/out', tok.admin, { method: 'POST', body: { product_id: p, location_id: ids[A].locs[0], quantity: 999999999 } });
    assert.ok(bad.status >= 400, 'stock-out beyond available is rejected and rolled back');
    assert.equal((await call('/reports/summary', tok.admin)).cache, 'HIT');
  });

  await t.test('isolation: tenants and warehouse scopes never share entries', async () => {
    const admin = await call('/reports/summary', tok.admin);
    const mgr = await call('/reports/summary', tok.manager);
    const otherTenant = await call('/reports/summary', tok.adminB);
    assert.equal(mgr.cache, 'MISS', 'manager scope has its own entry');
    assert.equal(otherTenant.cache, 'MISS', 'tenant B has its own entry');
    assert.notDeepEqual(mgr.json.data, admin.json.data);
    assert.notDeepEqual(otherTenant.json.data, admin.json.data);
    assert.equal((await call('/reports/summary', tok.manager)).cache, 'HIT');
    if (mock) {
      const keys = await mock.keys('stocklyte:*');
      assert.ok(keys.every((k) => /^stocklyte:(cachetest_a|cachetest_b|_platform):/.test(k)), 'every key is tenant-prefixed');
      assert.ok(keys.some((k) => k.startsWith(`stocklyte:${B}:inventory:`)));
    }
    // RBAC still runs before the cache: staff cannot read admin-only routes
    const staff = signAccessToken({ sub: ids[A].managerId, role: 'staff', tenant_schema: A, location_id: ids[A].locs[0] });
    assert.equal((await call('/audit?limit=5', staff)).status, 403);
    assert.equal((await call('/admin/dashboard/stats', tok.admin)).status, 403, 'tenant admin never gets the cached platform stats');
  });

  await t.test('filters / parameters produce distinct entries; paginated lists are not cached', async () => {
    const out1 = await call('/transactions/summary?type=out', tok.admin);
    const in1 = await call('/transactions/summary?type=in', tok.admin);
    assert.equal(in1.cache, 'MISS');
    assert.notDeepEqual(in1.json.data, out1.json.data);
    assert.equal((await call('/transactions/summary?type=out', tok.admin)).cache, 'HIT');
    assert.equal((await call('/categories?search=Category%201', tok.admin)).cache, 'MISS');
    const paged = await call('/categories?limit=5', tok.admin);
    assert.equal(paged.cache, null, 'cursor-paged requests always read PostgreSQL');
    assert.ok(paged.json.pagination);
    for (const live of ['/products?limit=5', '/stock?limit=5', '/transactions?limit=5', '/stock/low?limit=5']) {
      assert.equal((await call(live, tok.admin)).cache, null, `${live} is never cached`);
    }
  });

  await t.test('master data: create / update / delete invalidates the category list', async () => {
    await call('/categories', tok.admin);
    assert.equal((await call('/categories', tok.admin)).cache, 'HIT');
    const created = await call('/categories', tok.admin, { method: 'POST', body: { name: 'Cache Test Cat' } });
    assert.ok(created.status < 300);
    const list = await call('/categories', tok.admin);
    assert.equal(list.cache, 'MISS');
    assert.ok(list.json.data.some((c) => c.name === 'Cache Test Cat'), 'created row visible immediately');
    const upd = await call(`/categories/${created.json.data.id}`, tok.admin, { method: 'PUT', body: { name: 'Cache Test Cat 2' } });
    assert.ok(upd.status < 300);
    assert.ok((await call('/categories', tok.admin)).json.data.some((c) => c.name === 'Cache Test Cat 2'), 'update visible');
    const del = await call(`/categories/${created.json.data.id}`, tok.admin, { method: 'DELETE' });
    assert.ok(del.status < 300);
    assert.ok(!(await call('/categories', tok.admin)).json.data.some((c) => c.id === created.json.data.id), 'delete visible');
  });

  await t.test('subscription: cached on every request, but suspension applies immediately', async () => {
    await call('/categories', tok.adminB);
    const hit = await call('/categories', tok.adminB);
    assert.equal(hit.queries, 0, 'subscription check served from Redis');
    const s = await call(`/admin/companies/${B}/suspend`, tok.superAdmin, { method: 'POST' });
    assert.ok(s.status < 300, JSON.stringify(s.json));
    assert.equal((await call('/categories', tok.adminB)).status, 402, 'suspended tenant blocked at once');
    const r = await call(`/admin/companies/${B}/reactivate`, tok.superAdmin, { method: 'POST' });
    assert.ok(r.status < 300);
    assert.equal((await call('/categories', tok.adminB)).status, 200, 'reactivated at once');
  });

  await t.test('stampede: 30 concurrent requests after invalidation compute the summary once', async () => {
    await cache.invalidate(A, ['inventory']);
    const one = await call('/reports/summary', tok.admin); // measure one computation
    await cache.invalidate(A, ['inventory']);
    const before = dbQueries;
    const res = await Promise.all(Array.from({ length: 30 }, () => call('/reports/summary', tok.admin)));
    const used = dbQueries - before;
    assert.ok(res.every((r) => r.status === 200));
    assert.ok(used <= one.queries + 2, `30 concurrent misses ran ${used} queries (one computation = ${one.queries})`);
  });

  await t.test('Redis outage: correct responses from PostgreSQL, then automatic recovery', async () => {
    const real = (await call('/reports/summary', tok.admin)).json;
    const broken = { status: 'ready', get: async () => { throw Object.assign(new Error('down'), { code: 'ECONNREFUSED' }); }, multi: () => { throw new Error('down'); }, info: async () => '' };
    // Simulated outage: every Redis call fails (works with the mock and a real server).
    cache._setClient(broken);
    const r1 = await call('/reports/summary', tok.admin);
    const r2 = await call('/reports/summary', tok.admin);
    assert.deepEqual([r1.status, r1.cache, r2.cache], [200, 'BYPASS', 'BYPASS']);
    assert.deepEqual(r1.json, real, 'same data from PostgreSQL');
    const p = (await pool.query(`select id from ${A}.products where is_active order by name limit 1`)).rows[0].id;
    const w = await call('/stock/in', tok.admin, { method: 'POST', body: { product_id: p, location_id: ids[A].locs[0], quantity: 1 } });
    assert.ok(w.status < 300, 'writes keep working while Redis is down');
    cache._setClient(mock); // mock, or null = back to the real Redis connection pool
    await new Promise((r) => setTimeout(r, 350)); // breaker window
    // the write during the outage could not bump the version: entries written
    // before it expire by TTL (≤ 30 s for the dashboard) — documented trade-off.
    await cache.invalidate(A, ['inventory']);
    assert.equal((await call('/reports/summary', tok.admin)).cache, 'MISS');
    assert.equal((await call('/reports/summary', tok.admin)).cache, 'HIT');
  });

  await t.test('monitoring: super-admin cache stats', async () => {
    const s = await call('/admin/cache/stats', tok.superAdmin);
    assert.equal(s.status, 200);
    assert.ok(s.json.data.hits > 0 && s.json.data.misses > 0 && s.json.data.invalidations > 0);
    assert.ok(!JSON.stringify(s.json).includes('redis://'), 'no connection details exposed');
    t.diagnostic(`STATS ${JSON.stringify(s.json.data)}`);
  });
});

test.after(async () => {
  if (!pool) return;
  for (const s of [A, B]) {
    await pool.query(`drop schema if exists ${s} cascade`).catch(() => {});
    await pool.query('delete from public.tenant_user_index where schema_name = $1', [s]).catch(() => {});
    await pool.query('delete from public.companies where schema_name = $1', [s]).catch(() => {});
  }
  await pool.end();
});
