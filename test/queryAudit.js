'use strict';
/**
 * Query performance audit (OPTIMIZATION.txt). LOCAL throwaway databases only.
 *
 * Boots the real API in-process against a large seeded tenant, calls every
 * read endpoint (admin + warehouse manager), and records EVERY SQL statement
 * the endpoint runs with its duration — so the slowest endpoints and the
 * statements behind them are ranked from real behaviour, not guesses.
 *
 *   AUDIT_DATABASE_URL=postgres://postgres@localhost:55432/stocklyte_pagtest \
 *   node test/queryAudit.js --seed            # (re)build tenant optaudit, then profile
 *   node test/queryAudit.js                   # profile only
 *   node test/queryAudit.js --json out.json   # also write raw results
 *
 * Env: AUDIT_PRODUCTS (100000), AUDIT_TX (1000000), AUDIT_RUNS (3).
 * Redis is disabled: this measures PostgreSQL work, not cache hits.
 */
const fs = require('fs');
const path = require('path');

const DB_URL = process.env.AUDIT_DATABASE_URL;
if (!DB_URL) { console.error('AUDIT_DATABASE_URL required'); process.exit(1); }
const dbName = new URL(DB_URL).pathname.slice(1);
if (!/test/i.test(dbName) || /^stocklyte_(test|production)$/.test(dbName)) {
  console.error(`Refusing database ${dbName}: local throwaway databases only`); process.exit(1);
}
const SEED = process.argv.includes('--seed');
const JSON_OUT = process.argv.includes('--json') ? process.argv[process.argv.indexOf('--json') + 1] : null;
const RUNS = Number(process.env.AUDIT_RUNS || 3);
const SNAP = process.argv.includes('--snapshot') ? process.argv[process.argv.indexOf('--snapshot') + 1] : null;
const ONLY = process.env.AUDIT_ONLY ? new RegExp(process.env.AUDIT_ONLY, 'i') : null;
const bodies = {};
const S = 'optaudit';
const PORT = 45000 + Math.floor(Math.random() * 900);
const BASE = `http://127.0.0.1:${PORT}/api/v1`;

Object.assign(process.env, {
  DATABASE_URL: DB_URL, PGSSL: 'disable', PORT: String(PORT), NODE_ENV: 'test',
  DISABLE_TRIAL_CRON: 'true', DISABLE_PARTITION_CRON: 'true',
  JWT_SECRET: 'audit-secret', JWT_REFRESH_SECRET: 'audit-refresh',
  SUPABASE_URL: 'http://127.0.0.1:1', SUPABASE_SERVICE_ROLE_KEY: 'x', SUPABASE_ANON_KEY: 'x',
  RATE_LIMIT_MAX: '100000000', REDIS_ENABLED: 'false', LOG_LEVEL: 'error',
});

// ── SQL recorder: wraps every pg Client.query (pool.query goes through it) ──
const pg = require('pg');
let current = null; // endpoint label being measured (requests run one at a time)
const stmts = []; // { ep, sql, ms }
const origQuery = pg.Client.prototype.query;
pg.Client.prototype.query = function (config, values, cb) {
  const sql = typeof config === 'string' ? config : config && config.text;
  const t0 = process.hrtime.bigint();
  const ret = origQuery.call(this, config, values, cb);
  if (ret && typeof ret.then === 'function' && sql && current) {
    const ep = current;
    ret.then(() => {
      stmts.push({ ep, sql: sql.replace(/\s+/g, ' ').trim(), ms: Number(process.hrtime.bigint() - t0) / 1e6 });
    }, () => {});
  }
  return ret;
};

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };

async function seed(pool) {
  const { seedTenant } = require('./helpers/seed');
  const { createTenantSchema } = require('../src/utils/tenantProvisioning');
  const q = (s, p) => pool.query(s, p);
  await q(`drop schema if exists ${S} cascade`);
  await q('delete from public.tenant_user_index where schema_name = $1', [S]);
  await q('delete from public.companies where schema_name = $1', [S]);
  await createTenantSchema(S);
  await q(`insert into public.companies (name, schema_name, subscription_status) values ($1, $1, 'active')`, [S]);
  const products = Number(process.env.AUDIT_PRODUCTS || 100000);
  const tx = Number(process.env.AUDIT_TX || 1000000);
  const c = await pool.connect();
  let ids;
  try {
    console.log(`seeding ${S}: ${products} products, ${tx} transactions…`);
    ids = await seedTenant(c, S, { products, tx, audit: 50000, users: 50 });
    // Spread transactions over ~2 years (newest first) like a real ledger.
    await c.query(`set session_replication_role = replica`);
    await c.query(`update ${S}.stock_transactions t set created_at = now() - make_interval(secs => (x.rn::float8 / $1) * 730 * 86400)
                   from (select id, row_number() over (order by created_at desc, id desc) rn from ${S}.stock_transactions) x where x.id = t.id`, [tx]);
    await c.query(`set session_replication_role = origin`);
    // Mirror production: yearly partitions (migrations/proposed/040), if the kit is installed.
    const kit = (await c.query(`select to_regproc('public.stocklyte_partition_stock_transactions') is not null as k`)).rows[0].k;
    if (kit) {
      await c.query('begin');
      const r = await c.query(`select public.stocklyte_partition_stock_transactions($1, 'year') r`, [S]);
      await c.query('commit');
      await c.query(`drop table ${S}.stock_transactions_legacy`);
      console.log('partitioned like production:', JSON.stringify(r.rows[0].r));
    }
    await c.query(`vacuum analyze`);
  } finally { c.release(); }
  return ids;
}

(async () => {
  const pool = new pg.Pool({ connectionString: DB_URL });
  if (SEED) await seed(pool);
  const one = async (s, p) => (await pool.query(s, p)).rows[0];
  const admin = await one(`select id from ${S}.admin_users where role = 'admin' order by email limit 1`);
  const mgr = await one(`select id, location_id from ${S}.admin_users where role = 'manager' order by email limit 1`);
  const loc = await one(`select id from ${S}.locations order by name limit 1`);
  const prod = await one(`select product_id id from ${S}.stock_transactions group by 1 order by count(*) desc limit 1`);
  const p2 = await one(`select id, sku, barcode, category_id from ${S}.products where barcode is not null order by name offset 500 limit 1`) ||
             await one(`select id, sku, barcode, category_id from ${S}.products order by name offset 500 limit 1`);
  const tx = await one(`select id from ${S}.stock_transactions order by created_at desc offset 5000 limit 1`);
  const rack = await one(`select r.id from ${S}.racks r join ${S}.rack_stock rs on rs.rack_id = r.id limit 1`);
  const bin = await one(`select id, rack_id from ${S}.bins limit 1`);
  const tr = await one(`select id from ${S}.transfers order by created_at desc limit 1`);
  const pr = await one(`select id from ${S}.product_requests order by created_at desc limit 1`);
  const cnt = await one(`select (select count(*) from ${S}.products)::int p, (select count(*) from ${S}.stock_transactions)::int t, (select count(*) from ${S}.stock)::int s`);

  const { signAccessToken } = require('../src/utils/jwt');
  const tok = {
    A: signAccessToken({ sub: admin.id, role: 'admin', tenant_schema: S }),
    M: signAccessToken({ sub: mgr.id, role: 'manager', tenant_schema: S, location_id: mgr.location_id }),
    SA: signAccessToken({ sub: '00000000-0000-0000-0000-00000000aaaa', role: 'super_admin' }),
  };
  const d = (days) => new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
  const today = d(0);
  const R30 = `from_date=${d(30)}&to_date=${today}&tz=330`;

  // [module, label, path, token]
  const E = [
    ['Products', 'list (newest)', '/products?limit=50', 'A'],
    ['Products', 'list sort=name', '/products?limit=50&sort=name', 'A'],
    ['Products', 'search name', '/products?limit=50&search=Product%200004', 'A'],
    ['Products', 'search sku', `/products?limit=50&search=${encodeURIComponent(p2.sku || 'SKU')}`, 'A'],
    ['Products', 'search substring', '/products?limit=50&search=duct%2000', 'A'],
    ['Products', 'category filter', `/products?limit=50&category_id=${p2.category_id}`, 'A'],
    ['Products', 'low stock filter', '/products?limit=50&low_stock=true', 'A'],
    ['Products', 'manager list', '/products?limit=50', 'M'],
    ['Products', 'by barcode', `/products/barcode/${encodeURIComponent(p2.barcode || p2.sku || 'x')}`, 'A'],
    ['Products', 'details', `/products/${p2.id}`, 'A'],
    ['Products', 'racks of product', `/products/${prod.id}/racks`, 'A'],
    ['Categories', 'list', '/categories?limit=50', 'A'],
    ['Categories', 'details', `/categories/${p2.category_id}`, 'A'],
    ['Warehouses', 'locations', '/locations?limit=50', 'A'],
    ['Warehouses', 'location details', `/locations/${loc.id}`, 'A'],
    ['Warehouses', 'clusters', '/clusters?limit=50', 'A'],
    ['Warehouses', 'cluster relationships', '/cluster-relationships?limit=50', 'A'],
    ['Warehouses', 'routing rules', '/routing-rules?limit=50', 'A'],
    ['Warehouses', 'racks', `/racks?location_id=${loc.id}&limit=50`, 'A'],
    ['Warehouses', 'rack stock', `/racks/${rack ? rack.id : bin.rack_id}/stock?limit=50`, 'A'],
    ['Warehouses', 'bins', `/bins?rack_id=${bin.rack_id}&limit=50`, 'A'],
    ['Warehouses', 'bin stock', `/bins/${bin.id}/stock?limit=50`, 'A'],
    ['Inventory', 'stock list', '/stock?limit=50', 'A'],
    ['Inventory', 'stock by warehouse', `/stock?location_id=${loc.id}&limit=50`, 'A'],
    ['Inventory', 'stock search', '/stock?limit=50&search=Product%200004', 'A'],
    ['Inventory', 'low stock', '/stock/low?limit=50', 'A'],
    ['Inventory', 'low stock (manager)', '/stock/low?limit=50', 'M'],
    ['Transactions', 'history page 1', '/transactions?limit=50', 'A'],
    ['Transactions', 'history by warehouse', `/transactions?limit=50&location_id=${loc.id}`, 'A'],
    ['Transactions', 'history by product', `/transactions?limit=50&product_id=${prod.id}`, 'A'],
    ['Transactions', 'history type=out 30d', `/transactions?limit=50&type=out&${R30}`, 'A'],
    ['Transactions', 'history (manager)', '/transactions?limit=50', 'M'],
    ['Transactions', 'details', `/transactions/${tx.id}`, 'A'],
    ['Transactions', 'summary (no dates)', '/transactions/summary', 'A'],
    ['Transactions', 'summary 30 days', `/transactions/summary?${R30}`, 'A'],
    ['Dashboard', 'reports/summary (admin)', '/reports/summary', 'A'],
    ['Dashboard', 'reports/summary (manager)', '/reports/summary', 'M'],
    ['Reports', 'stock-movement 30d', `/reports/stock-movement?${R30}`, 'A'],
    ['Reports', 'by-location', '/reports/by-location', 'A'],
    ['Reports', 'by-category', '/reports/by-category', 'A'],
    ['Reports', 'expiry alerts', '/reports/expiry-alerts?days=30&limit=50', 'A'],
    ['Reports', 'current stock', '/reports/current-stock?limit=50', 'A'],
    ['Reports', 'current stock low', '/reports/current-stock?limit=50&status=low', 'A'],
    ['Reports', 'product report 30d', `/reports/product/${prod.id}?period=30`, 'A'],
    ['Reports', 'inventory movement 30d', `/reports/inventory-movement?limit=50&${R30}`, 'A'],
    ['Reports', 'inventory movement summary', `/reports/inventory-movement/summary?${R30}`, 'A'],
    ['Reports', 'transactions CSV 30d', `/reports/export/csv?${R30}`, 'A'],
    ['Predictions', 'products', '/predictions/products?limit=50', 'A'],
    ['Predictions', 'summary', '/predictions/summary', 'A'],
    ['Predictions', 'product', `/predictions/product/${prod.id}`, 'A'],
    ['Transfers', 'list', '/transfers?limit=50', 'A'],
    ['Transfers', 'details', `/transfers/${tr.id}`, 'A'],
    ['Transfers', 'report summary', '/transfers/reports/summary', 'A'],
    ['Requests', 'list', '/product-requests?limit=50', 'A'],
    ['Requests', 'details', `/product-requests/${pr.id}`, 'A'],
    ['Requests', 'report summary', '/product-requests/reports/summary', 'A'],
    ['Users', 'team', '/team?limit=50', 'A'],
    ['Users', 'me', '/auth/me', 'A'],
    ['Audit', 'audit log', '/audit?limit=50', 'A'],
    ['Notifications', 'list', '/notifications?limit=50', 'A'],
    ['Exports', 'history', '/exports?limit=50', 'A'],
    ['Admin', 'companies', '/admin/companies?limit=50', 'SA'],
    ['Admin', 'dashboard stats', '/admin/dashboard/stats', 'SA'],
  ];

  require('../src/index');
  for (let i = 0; i < 100; i++) { try { await fetch(`http://127.0.0.1:${PORT}/health`); break; } catch (_) { await new Promise((r) => setTimeout(r, 100)); } }

  const results = [];
  for (const [mod, label, p, who] of E) {
    const key = `${mod} · ${label}`;
    if (ONLY && !ONLY.test(key)) continue;
    const times = [];
    let status = 0; let bytes = 0;
    for (let i = 0; i <= RUNS; i++) {
      current = i === 0 ? null : `${key}#${i}`; // run 0 = warm-up, not recorded
      const t0 = performance.now();
      const res = await fetch(`${BASE}${p}`, { headers: { Authorization: `Bearer ${tok[who]}` } });
      const buf = await res.arrayBuffer();
      if (SNAP && i === RUNS) { const txt = Buffer.from(buf).toString('utf8'); try { bodies[key] = JSON.parse(txt); } catch (_) { bodies[key] = txt; } }
      if (i > 0) times.push(performance.now() - t0);
      status = res.status; bytes = buf.byteLength;
      await new Promise((r) => setImmediate(r));
    }
    current = null;
    await new Promise((r) => setTimeout(r, 20));
    // Statements of the median run
    const runNo = 1 + times.indexOf(median(times));
    const mine = stmts.filter((s) => s.ep === `${key}#${runNo}`);
    const business = mine.filter((s) => !/^(BEGIN|COMMIT|ROLLBACK|select set_config)/i.test(s.sql));
    results.push({ module: mod, label, path: p, role: who, status, bytes, ms: median(times), queries: business.length,
      db_ms: business.reduce((a, s) => a + s.ms, 0),
      top: business.sort((a, b) => b.ms - a.ms).slice(0, 3).map((s) => ({ ms: +s.ms.toFixed(1), sql: s.sql.slice(0, 220) })) });
    process.stdout.write(`${status} ${median(times).toFixed(1).padStart(8)} ms  q=${String(business.length).padStart(2)}  ${key}\n`);
  }
  console.log(`\nDATA ${JSON.stringify(cnt)}`);
  console.log('\nSLOWEST ENDPOINTS');
  for (const r of [...results].sort((a, b) => b.ms - a.ms).slice(0, 15)) {
    console.log(`${r.ms.toFixed(1).padStart(8)} ms  db=${r.db_ms.toFixed(1)} q=${r.queries} ${(r.bytes / 1024).toFixed(0)}KB  ${r.module} · ${r.label} [${r.role}]`);
    for (const t of r.top) console.log(`           ${String(t.ms).padStart(7)} ms  ${t.sql}`);
  }
  const bad = results.filter((r) => r.status >= 400);
  if (bad.length) console.log('\nNON-2xx:', bad.map((r) => `${r.status} ${r.module} · ${r.label}`).join('; '));
  if (process.argv.includes('--metrics')) {
    const m = await (await fetch(`${BASE}/admin/metrics`, { headers: { Authorization: `Bearer ${tok.SA}` } })).json();
    const d = m.data;
    console.log('METRICS', JSON.stringify({ requests: d.http.requests, errors_5xx: d.http.errors_5xx, http_ms: d.http.latency_ms, paged_ms: d.http.paginated_lists_ms,
      dashboard: d.http.dashboard_ms && { p95: d.http.dashboard_ms.p95, avg_queries: d.http.dashboard_ms.avg_queries },
      db: { queries: d.db.queries, latency_ms: d.db.latency_ms, slow: d.db.slow_queries }, pool: d.db.pool, loop: d.process.event_loop_delay_ms,
      cache: d.cache && { enabled: d.cache.enabled, connected: d.cache.connected }, exports: d.exports && { total: d.exports.total } }));
    console.log('TOP ROUTES', d.http.slowest_routes.slice(0, 5).map((r) => `${r.route} p95=${r.p95} db=${r.avg_db_ms} q=${r.avg_queries}`).join(' | '));
    console.log('RECENT SLOW', JSON.stringify(d.db.recent_slow.slice(0, 2)));
  }
  if (SNAP) fs.writeFileSync(path.resolve(SNAP), JSON.stringify(bodies));
  if (JSON_OUT) fs.writeFileSync(path.resolve(JSON_OUT), JSON.stringify({ data: cnt, results }, null, 2));
  await pool.end();
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
