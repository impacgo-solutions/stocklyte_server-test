'use strict';
// End-to-end pagination test against a REAL PostgreSQL database with 1 lakh+
// rows per high-volume table. Boots the actual API (src/index.js) and calls it
// over HTTP with signed tokens.
//
// SAFETY: never point this at production. It only runs when
// PAGINATION_TEST_DATABASE_URL is set, refuses database names that don't
// contain "test", and only creates / drops its own `pagtest_a` / `pagtest_b`
// schemas and their public.companies / tenant_user_index rows.
// The database must already have public + template (setup.sql, migrate.sql,
// migrations/001–037).
//
//   PAGINATION_TEST_DATABASE_URL=postgres://postgres@localhost:55432/stocklyte_pagtest \
//   node --test --test-force-exit --test-timeout=900000 test/pagination.integration.test.js
//
// Optional: PAGINATION_TEST_ONLY=<regex> runs only matching checks (seeding
// always runs), PAGINATION_TEST_PRODUCTS (default 100000), PAGINATION_TEST_TX
// (default 1.2 x products; e.g. 1000000 for the 10-lakh run), PAGINATION_TEST_KEEP=1
// (keep the seeded schemas for manual poking).
const test = require('node:test');
const { seedTenant } = require('./helpers/seed');
const assert = require('node:assert/strict');

const DB_URL = process.env.PAGINATION_TEST_DATABASE_URL;
const SKIP = !DB_URL ? 'PAGINATION_TEST_DATABASE_URL not set' : false;
const N_PRODUCTS = Number(process.env.PAGINATION_TEST_PRODUCTS) || 100000;
const N_TX = Number(process.env.PAGINATION_TEST_TX) || Math.round(N_PRODUCTS * 1.2);
const N_AUDIT = N_PRODUCTS;
const PORT = 39000 + Math.floor(Math.random() * 900);
const BASE = `http://127.0.0.1:${PORT}/api/v1`;
const A = 'pagtest_a';
const B = 'pagtest_b';

let pool;
let tokens = {};
const timings = [];
let ids = {};

if (DB_URL) {
  if (!/test/i.test(new URL(DB_URL).pathname)) {
    throw new Error('Refusing to run: database name must contain "test"');
  }
  Object.assign(process.env, {
    DATABASE_URL: DB_URL,
    PGSSL: 'disable',
    PORT: String(PORT),
    NODE_ENV: 'test',
    DISABLE_TRIAL_CRON: 'true',
    JWT_SECRET: 'pagination-test-secret',
    JWT_REFRESH_SECRET: 'pagination-test-refresh',
    SUPABASE_URL: 'http://127.0.0.1:1',
    SUPABASE_SERVICE_ROLE_KEY: 'x',
    SUPABASE_ANON_KEY: 'x',
    RATE_LIMIT_MAX: '1000000',
    // Isolated from any local Redis: tenants are dropped/re-created under the
    // same schema name every run (the other integration suites do the same).
    REDIS_ENABLED: 'false',
  });
}

async function api(path, token, { timed } = {}) {
  const t0 = performance.now();
  const res = await fetch(`${BASE}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  const ms = performance.now() - t0;
  const body = await res.json();
  if (timed) timings.push({ path: timed, ms: Math.round(ms) });
  if (res.status !== 200) throw new Error(`${path} -> ${res.status} ${JSON.stringify(body)}`);
  return body;
}


// Follows pagination.next_cursor from the first page to the end.
async function walkCursor(path, token, { onPage } = {}) {
  const sep = path.includes('?') ? '&' : '?';
  const rows = [];
  let pages = 0;
  let r = await api(path, token);
  const first = r;
  for (;;) {
    pages++;
    rows.push(...r.data);
    assert.ok(r.pagination, 'pagination block present');
    assert.equal(r.pagination.has_more, r.pagination.next_cursor !== null);
    if (onPage) await onPage(pages);
    if (!r.pagination.has_more) break;
    r = await api(`${path}${sep}cursor=${encodeURIComponent(r.pagination.next_cursor)}`, token);
  }
  return { rows, pages, first };
}

function assertSameSequence(actualIds, expectedIds, label) {
  assert.equal(new Set(actualIds).size, actualIds.length, `${label}: no duplicates`);
  assert.equal(actualIds.length, expectedIds.length, `${label}: no missing rows`);
  const firstDiff = actualIds.findIndex((id, i) => id !== expectedIds[i]);
  assert.equal(firstDiff, -1, `${label}: order matches SQL ORDER BY (first diff at ${firstDiff})`);
}

test('pagination end-to-end (1 lakh+ rows)', { skip: SKIP, timeout: Number(process.env.PAGINATION_TEST_TIMEOUT) || 3 * 3600000 }, async (t) => {
  const { Pool } = require('pg');
  pool = new Pool({ connectionString: DB_URL });
  const { createTenantSchema } = require('../src/utils/tenantProvisioning');
  const { signAccessToken } = require('../src/utils/jwt');

  // ── provision + seed ──────────────────────────────────────────────────────
  for (const s of [A, B]) {
    await pool.query(`drop schema if exists ${s} cascade`);
    await pool.query('delete from public.tenant_user_index where schema_name = $1', [s]);
    await pool.query('delete from public.companies where schema_name = $1', [s]);
    await createTenantSchema(s);
    await pool.query(
      `insert into public.companies (name, schema_name, subscription_status, trial_ends_at)
       values ($1, $1, 'active', now() + interval '1 year')`,
      [s]
    );
  }
  const seedStart = Date.now();
  const client = await pool.connect();
  try {
    ids[A] = await seedTenant(client, A, { products: N_PRODUCTS, tx: N_TX, audit: N_AUDIT, users: 150 });
    ids[B] = await seedTenant(client, B, { products: 50, tx: 40, audit: 20, users: 3 });
  } finally {
    client.release();
  }
  for (const s of [A, B]) {
    await pool.query(
      `insert into public.tenant_user_index (user_id, schema_name, email)
       select id, $1, lower(email) from ${s}.admin_users`,
      [s]
    );
  }
  t.diagnostic(`seeded in ${Math.round((Date.now() - seedStart) / 1000)}s: ${N_PRODUCTS} products, ${N_TX} transactions, ${N_AUDIT} audit rows`);

  tokens.admin = signAccessToken({ sub: ids[A].adminId, role: 'admin', tenant_schema: A });
  tokens.manager = signAccessToken({ sub: ids[A].managerId, role: 'manager', tenant_schema: A, location_id: ids[A].locs[0] });
  tokens.staff = signAccessToken({ sub: ids[A].managerId, role: 'staff', tenant_schema: A, location_id: ids[A].locs[0] });
  tokens.viewer = signAccessToken({ sub: ids[A].adminId, role: 'viewer', tenant_schema: A });
  tokens.adminB = signAccessToken({ sub: ids[B].adminId, role: 'admin', tenant_schema: B });
  tokens.superAdmin = signAccessToken({ sub: '00000000-0000-0000-0000-00000000aaaa', role: 'super_admin' });

  require('../src/index');
  for (let i = 0; i < 50; i++) {
    try { await fetch(`http://127.0.0.1:${PORT}/health`); break; } catch (_) { await new Promise((r) => setTimeout(r, 100)); }
  }

  const q = (sql, params) => pool.query(sql, params).then((r) => r.rows);
  const ONLY = process.env.PAGINATION_TEST_ONLY ? new RegExp(process.env.PAGINATION_TEST_ONLY) : null;
  const tt = (name, fn) => t.test(name, { skip: ONLY && !ONLY.test(name) ? 'not in PAGINATION_TEST_ONLY' : false }, fn);

  // ── products ──────────────────────────────────────────────────────────────
  await tt('products: first / middle / last / beyond-last pages', async () => {
    const [{ count: active }] = await q(`select count(*)::int as count from ${A}.products where is_active`);
    const first = await api('/products?page=1&limit=50', tokens.admin, { timed: 'products p1' });
    assert.equal(first.meta.total, active);
    assert.equal(first.data.length, 50);
    assert.equal(first.meta.has_previous, false);
    assert.equal(first.meta.has_next, true);
    assert.equal(first.meta.total_pages, Math.ceil(active / 50));
    assert.equal(first.meta.pages, first.meta.total_pages); // legacy field kept
    const mid = Math.floor(first.meta.total_pages / 2);
    const middle = await api(`/products?page=${mid}&limit=50`, tokens.admin, { timed: 'products middle page' });
    assert.equal(middle.data.length, 50);
    const lastPage = first.meta.total_pages;
    const last = await api(`/products?page=${lastPage}&limit=50`, tokens.admin, { timed: 'products last page' });
    assert.equal(last.data.length, active - (lastPage - 1) * 50);
    assert.equal(last.meta.has_next, false);
    const beyond = await api(`/products?page=${lastPage + 1}&limit=50`, tokens.admin);
    assert.equal(beyond.data.length, 0);
    assert.ok(Array.isArray(first.data[0].stock), 'stock relation attached');
  });

  await tt('products: walking every page returns each row exactly once', async () => {
    const [{ count: total }] = await q(`select count(*)::int as count from ${A}.products where is_active`);
    const seen = new Set();
    let dupes = 0;
    for (let page = 1; ; page++) {
      const r = await api(`/products?page=${page}&limit=200`, tokens.admin);
      for (const p of r.data) { if (seen.has(p.id)) dupes++; seen.add(p.id); }
      if (!r.meta.has_next) break;
    }
    assert.equal(dupes, 0, 'no duplicates across pages (created_at ties broken by id)');
    assert.equal(seen.size, total, 'no missing rows');
  });

  await tt('products: search, category, archived, low_stock, location filters match SQL', async () => {
    const s = await api('/products?search=Product%200999&limit=20', tokens.admin, { timed: 'products search' });
    const [{ count: sc }] = await q(`select count(*)::int as count from ${A}.products where is_active and (name ilike '%Product 0999%' or sku ilike '%Product 0999%' or barcode ilike '%Product 0999%')`);
    assert.equal(s.meta.total, sc);
    const cat = (await q(`select id from ${A}.categories order by name limit 1`))[0].id;
    const c = await api(`/products?category_id=${cat}&limit=10`, tokens.admin);
    const [{ count: cc }] = await q(`select count(*)::int as count from ${A}.products where is_active and category_id = $1`, [cat]);
    assert.equal(c.meta.total, cc);
    const ar = await api('/products?archived=true&limit=10', tokens.admin);
    const [{ count: ac }] = await q(`select count(*)::int as count from ${A}.products where not is_active`);
    assert.equal(ar.meta.total, ac);
    assert.ok(ar.data.every((p) => p.is_active === false));
    const low = await api('/products?low_stock=true&limit=100', tokens.admin, { timed: 'products low_stock' });
    const [{ count: lc }] = await q(`select count(*)::int as count from ${A}.products p where p.is_active and exists (
      select 1 from ${A}.stock s where s.product_id = p.id and (s.quantity - s.reserved_quantity) <= coalesce(p.low_stock_threshold, 10))`);
    assert.equal(low.meta.total, lc);
    assert.ok(low.data.length === Math.min(100, lc), 'low_stock is paged in SQL, not in memory');
    const loc2 = ids[A].locs[1];
    const l = await api(`/products?location_id=${loc2}&limit=10`, tokens.admin, { timed: 'products location filter' });
    const [{ count: lcount }] = await q(`select count(*)::int as count from ${A}.products p where p.is_active and exists (select 1 from ${A}.stock s where s.product_id = p.id and s.location_id = $1)`, [loc2]);
    assert.equal(l.meta.total, lcount);
  });

  await tt('products: manager is scoped to own warehouse; limit is clamped', async () => {
    const r = await api(`/products?location_id=${ids[A].locs[1]}&limit=100000`, tokens.manager);
    assert.equal(r.meta.limit, 200, 'limit clamped to max');
    for (const p of r.data) assert.ok(p.stock.every((s) => s.location_id === ids[A].locs[0]));
  });

  await tt('tenant isolation: tenant B never sees tenant A rows', async () => {
    const r = await api('/products?limit=200', tokens.adminB);
    assert.equal(r.meta.total, 49); // 50 seeded, 1 archived
    const aIds = new Set((await q(`select id from ${A}.products where name = any($1)`, [r.data.map((p) => p.name)])).map((x) => x.id));
    assert.ok(r.data.every((p) => !aIds.has(p.id)));
    const tx = await api('/transactions?limit=200', tokens.adminB);
    assert.equal(tx.meta.total, 40);
  });

  // ── transactions: offset + keyset ─────────────────────────────────────────
  await tt('transactions: offset pages and deep page', async () => {
    const first = await api('/transactions?page=1&limit=100', tokens.admin, { timed: 'transactions p1 (offset)' });
    assert.equal(first.meta.total, N_TX);
    assert.ok(first.meta.next_cursor);
    const deep = await api(`/transactions?page=${Math.floor(N_TX / 100) - 1}&limit=100`, tokens.admin, { timed: 'transactions deep page (offset)' });
    assert.equal(deep.data.length, 100);
  });

  await tt('transactions: keyset cursor walks all rows once, stable under concurrent inserts', async () => {
    const seen = new Set();
    let dupes = 0;
    let r = await api('/transactions?limit=200', tokens.admin);
    const total = r.meta.total;
    let pages = 1;
    let inserted = false;
    for (;;) {
      for (const x of r.data) { if (seen.has(x.id)) dupes++; seen.add(x.id); }
      if (!r.meta.has_next) break;
      if (!inserted && pages === 3) {
        // New rows arriving mid-scroll must not shift later pages.
        await q(`insert into ${A}.stock_transactions (product_id, transaction_type, quantity, to_location_id)
                 select id, 'in', 1, $1 from ${A}.products limit 25`, [ids[A].locs[0]]);
        inserted = true;
      }
      const path = `/transactions?limit=200&cursor=${encodeURIComponent(r.meta.next_cursor)}`;
      r = await api(path, tokens.admin, pages === 300 ? { timed: 'transactions deep page (cursor)' } : undefined);
      assert.equal(r.meta.total, null, 'count is not re-run on cursor pages');
      pages++;
    }
    assert.equal(dupes, 0);
    assert.equal(seen.size, total, 'every row present exactly once');
  });

  await tt('transactions: invalid cursor -> 400; filters respected; manager scope', async () => {
    const res = await fetch(`${BASE}/transactions?cursor=garbage`, { headers: { Authorization: `Bearer ${tokens.admin}` } });
    assert.equal(res.status, 400);
    const f = await api('/transactions?type=out&limit=50', tokens.admin, { timed: 'transactions type filter' });
    const [{ count }] = await q(`select count(*)::int as count from ${A}.stock_transactions where transaction_type = 'out'`);
    assert.equal(f.meta.total, count);
    const m = await api('/transactions?limit=50', tokens.manager);
    assert.ok(m.data.every((x) => x.from_location_id === ids[A].locs[0] || x.to_location_id === ids[A].locs[0]));
  });

  // ── audit (keyset) ────────────────────────────────────────────────────────
  await tt('audit: offset + cursor', async () => {
    const r = await api('/audit?limit=100', tokens.admin, { timed: 'audit p1' });
    const [{ count: auditCount }] = await q(`select count(*)::int as count from ${A}.audit_log`);
    assert.equal(r.meta.total, auditCount);
    assert.ok(auditCount >= N_AUDIT);
    const r2 = await api(`/audit?limit=100&cursor=${encodeURIComponent(r.meta.next_cursor)}`, tokens.admin, { timed: 'audit cursor page' });
    const overlap = r2.data.filter((x) => r.data.some((y) => y.id === x.id));
    assert.equal(overlap.length, 0);
    const p2 = await api('/audit?page=2&limit=100', tokens.admin);
    assert.deepEqual(p2.data.map((x) => x.id), r2.data.map((x) => x.id), 'cursor page == offset page 2');
  });

  // ── stock / low / current-stock / expiry / predictions / movement ─────────
  await tt('stock & stock/low: paged results equal the legacy full result', async () => {
    const legacyLow = await api('/stock/low', tokens.manager);
    assert.ok(Array.isArray(legacyLow.data) && !legacyLow.meta, 'legacy shape unchanged');
    const paged = [];
    for (let page = 1; ; page++) {
      const r = await api(`/stock/low?page=${page}&limit=500`, tokens.manager, page === 1 ? { timed: 'stock/low p1' } : undefined);
      paged.push(...r.data);
      if (!r.meta.has_next) break;
    }
    assert.equal(paged.length, legacyLow.data.length);
    assert.deepEqual(new Set(paged.map((x) => x.id)), new Set(legacyLow.data.map((x) => x.id)));
    const s = await api('/stock?page=1&limit=100', tokens.admin, { timed: 'stock p1' });
    const [{ count }] = await q(`select count(*)::int as count from ${A}.stock`);
    assert.equal(s.meta.total, count);
  });

  await tt('reports/current-stock: summary over the whole set', async () => {
    const r = await api('/reports/current-stock?page=1&limit=100', tokens.admin, { timed: 'current-stock p1 + summary' });
    const [g] = await q(`select count(*)::int as total,
        count(*) filter (where (s.quantity - s.reserved_quantity) <= 0)::int as out_of_stock,
        count(*) filter (where (s.quantity - s.reserved_quantity) > 0 and (s.quantity - s.reserved_quantity) <= coalesce(p.low_stock_threshold, 10))::int as low_stock
      from ${A}.stock s join ${A}.products p on p.id = s.product_id`);
    assert.equal(r.meta.total, g.total);
    assert.equal(r.meta.summary.out_of_stock, g.out_of_stock);
    assert.equal(r.meta.summary.low_stock, g.low_stock);
    assert.equal(r.meta.summary.in_stock, g.total - g.out_of_stock - g.low_stock);
    assert.equal(r.data.length, 100);
    const st = await api('/reports/current-stock?status=low_stock&page=2&limit=100', tokens.admin);
    assert.ok(st.data.every((x) => x.stock_status === 'low_stock'));
  });

  await tt('reports: expiry alerts / inventory movement / predictions paged', async () => {
    const legacy = await api('/reports/expiry-alerts?days=365', tokens.admin, { timed: 'expiry-alerts (legacy full)' });
    const p1 = await api('/reports/expiry-alerts?days=365&page=1&limit=100', tokens.admin, { timed: 'expiry-alerts p1' });
    assert.deepEqual(p1.data.map((x) => x.id), legacy.data.slice(0, 100).map((x) => x.id));
    assert.equal(p1.meta.has_next, legacy.data.length > 100);

    const today = new Date().toISOString().slice(0, 10);
    const mv = await api(`/reports/inventory-movement?from_date=2026-01-01&to_date=${today}&page=1&limit=100`, tokens.admin, { timed: 'inventory-movement p1' });
    assert.equal(mv.data.rows.length, 100);
    assert.equal(mv.meta.total, N_PRODUCTS - N_PRODUCTS / 50);

    const sum = await api('/predictions/summary', tokens.manager, { timed: 'predictions summary (full scan, unchanged)' });
    for (const risk of Object.keys(sum.data.by_risk)) {
      const r = await api(`/predictions/products?risk=${risk}&limit=50`, tokens.manager, risk === 'normal' ? { timed: 'predictions products p1' } : undefined);
      assert.equal(r.meta.total, sum.data.by_risk[risk], `SQL risk count == JS risk count for ${risk}`);
      assert.ok(r.data.every((x) => x.risk === risk));
    }
  });

  // ── small lists: legacy vs opt-in paging ─────────────────────────────────
  await tt('categories / locations / clusters / team / notifications: legacy + paged', async () => {
    const legacy = await api('/categories', tokens.admin);
    assert.equal(legacy.data.length, 30);
    assert.equal(legacy.meta, undefined);
    const paged = await api('/categories?page=2&limit=20', tokens.admin);
    assert.equal(paged.data.length, 10);
    assert.equal(paged.meta.total, 30);
    assert.equal((await api('/locations?limit=2', tokens.admin)).meta.total, 4);
    assert.ok(Array.isArray((await api('/clusters', tokens.admin)).data));
    const team = await api('/team?page=1&limit=50', tokens.admin, { timed: 'team p1' });
    assert.equal(team.meta.total, 152);
    assert.ok(team.data.every((u) => !('password_hash' in u)));
    const teamAll = [];
    for (let p = 1; p <= team.meta.total_pages; p++) teamAll.push(...(await api(`/team?page=${p}&limit=50`, tokens.admin)).data);
    assert.equal(new Set(teamAll.map((u) => u.id)).size, 152, 'tied created_at users not duplicated');
    const legacyN = await api('/notifications', tokens.admin);
    assert.equal(legacyN.data.length, 50);
    const n = await api('/notifications?page=3&limit=100', tokens.admin);
    assert.equal(n.meta.total, 1000);
    assert.equal(n.meta.unread, undefined, 'unread is computed with the first page only');
    assert.equal((await api('/notifications?limit=100', tokens.admin)).meta.unread, 333);
    assert.equal((await api('/notifications?unread=true&limit=10', tokens.admin)).meta.total, 333);
  });

  await tt('super admin companies: paged with primary admin, no N+1', async () => {
    const r = await api(`/admin/companies?search=pagtest&page=1&limit=10`, tokens.superAdmin, { timed: 'admin companies p1' });
    assert.equal(r.meta.total, 2);
    for (const c of r.data) assert.ok(c.admin_email && c.admin_email.startsWith('admin@'));
    const legacy = await api('/admin/companies', tokens.superAdmin);
    assert.ok(Array.isArray(legacy.data) && legacy.meta === undefined);
  });

  // ── cursor (keyset) pagination on every large list ──────────────────────
  await tt('cursor: products in every supported sort == SQL order (ties, NULL sku, mixed dirs)', async () => {
    const orders = {
      newest: 'created_at desc, id desc',
      name: 'name asc, id asc',
      name_desc: 'name desc, id asc',
      sku: '(sku is null) asc, sku asc, id asc',
    };
    for (const [sort, order] of Object.entries(orders)) {
      const expected = (await q(`select id from ${A}.products where is_active order by ${order}`)).map((x) => x.id);
      const { rows, first } = await walkCursor(`/products?limit=200&sort=${sort}`, tokens.admin);
      assert.equal(first.meta.total, expected.length);
      assertSameSequence(rows.map((x) => x.id), expected, `products sort=${sort}`);
    }
  });

  await tt('cursor: combined filters / search keep working across pages', async () => {
    const cat = (await q(`select id from ${A}.categories order by name limit 1`))[0].id;
    const loc2 = ids[A].locs[1];
    const expected = (await q(
      `select p.id from ${A}.products p
       where p.is_active and p.category_id = $1 and p.name ilike '%1%'
         and exists (select 1 from ${A}.stock s where s.product_id = p.id and s.location_id = $2)
         and exists (select 1 from ${A}.stock s where s.product_id = p.id and (s.quantity - s.reserved_quantity) <= coalesce(p.low_stock_threshold, 10))
       order by p.name, p.id`, [cat, loc2])).map((x) => x.id);
    const { rows } = await walkCursor(`/products?limit=37&sort=name&category_id=${cat}&search=1&location_id=${loc2}&low_stock=true`, tokens.admin);
    assertSameSequence(rows.map((x) => x.id), expected, 'products combined filters');

    const txExp = (await q(`select id from ${A}.stock_transactions where transaction_type = any($1) and (from_location_id = $2 or to_location_id = $2) order by created_at desc, id desc`,
      [['out', 'transfer'], ids[A].locs[1]])).map((x) => x.id);
    const { rows: tx } = await walkCursor(`/transactions?limit=200&type=out,transfer&location_id=${ids[A].locs[1]}`, tokens.admin);
    assertSameSequence(tx.map((x) => x.id), txExp, 'transactions type+warehouse');
  });

  await tt('cursor: transfers / product requests / notifications / audit == SQL order', async () => {
    const lists = [
      ['/transfers?limit=200', `select id from ${A}.transfers order by created_at desc, id desc`],
      ['/product-requests?limit=200', `select id from ${A}.product_requests order by created_at desc, id desc`],
      ['/notifications?limit=100', `select id from ${A}.notifications where user_id = '${ids[A].adminId}' order by created_at desc, id desc`],
      ['/notifications?limit=100&unread=true', `select id from ${A}.notifications where user_id = '${ids[A].adminId}' and not is_read order by created_at desc, id desc`],
      ['/team?limit=50', `select id from ${A}.admin_users order by created_at, id`],
    ];
    for (const [path, sql] of lists) {
      const expected = (await q(sql)).map((x) => x.id);
      const { rows } = await walkCursor(path, tokens.admin);
      assertSameSequence(rows.map((x) => x.id), expected, path);
    }
    const n = await api('/notifications?limit=10', tokens.admin);
    assert.equal(n.meta.unread, 333, 'unread count on first page');
  });

  await tt('cursor: stock / stock-low / current-stock / racks / bins / drill-downs == SQL order', async () => {
    const lists = [
      ['/stock?limit=500', `select s.id from ${A}.stock s join ${A}.products p on p.id = s.product_id join ${A}.locations l on l.id = s.location_id order by p.name, l.name, s.id`],
      ['/stock/low?limit=500', `select s.id from ${A}.stock s join ${A}.products p on p.id = s.product_id where p.is_active and (s.quantity - s.reserved_quantity) <= coalesce(p.low_stock_threshold, 10) order by (s.quantity - s.reserved_quantity), p.name, s.id`],
      ['/reports/current-stock?limit=500&status=low_stock', `select s.id from ${A}.stock s join ${A}.products p on p.id = s.product_id join ${A}.locations l on l.id = s.location_id where (s.quantity - s.reserved_quantity) > 0 and (s.quantity - s.reserved_quantity) <= coalesce(p.low_stock_threshold, 10) order by p.name, l.name, s.id`],
      ['/racks?limit=200', `select r.id from ${A}.racks r join ${A}.locations l on l.id = r.location_id order by l.name, r.code, r.id`],
      ['/bins?limit=200', `select b.id from ${A}.bins b join ${A}.racks r on r.id = b.rack_id order by r.code, b.code, b.id`],
    ];
    for (const [path, sql] of lists) {
      const expected = (await q(sql)).map((x) => x.id);
      const { rows, first } = await walkCursor(path, tokens.admin);
      assertSameSequence(rows.map((x) => x.id), expected, path);
      if (path.startsWith('/reports/current-stock')) assert.ok(first.meta.summary, 'summary on first page');
    }
    const rack = (await q(`select id from ${A}.racks where location_id = $1 order by code limit 1`, [ids[A].locs[0]]))[0].id;
    const expRs = (await q(`select rs.product_id from ${A}.rack_stock rs join ${A}.products p on p.id = rs.product_id where rs.rack_id = $1 order by p.name, rs.product_id`, [rack])).map((x) => x.product_id);
    const seen = [];
    let r = await api(`/racks/${rack}/stock?limit=200`, tokens.admin);
    for (;;) {
      seen.push(...r.data.products.map((x) => x.product_id));
      if (!r.data.pagination.has_more) break;
      r = await api(`/racks/${rack}/stock?limit=200&cursor=${encodeURIComponent(r.data.pagination.next_cursor)}`, tokens.admin);
    }
    assertSameSequence(seen, expRs, 'rack stock drill-down');
  });

  await tt('cursor: reports (expiry, predictions, movement) == their offset results', async () => {
    // Each expiry page re-evaluates the FIFO lot window (inherent to that
    // report), so at 10 lakh rows only the first 5 cursor pages are walked and
    // compared with the legacy full list; the per-page cost is reported.
    const legacy = await api('/reports/expiry-alerts?days=365', tokens.admin, { timed: 'expiry-alerts full list (legacy)' });
    const exp = [];
    let er = await api('/reports/expiry-alerts?days=365&limit=100', tokens.admin, { timed: 'expiry-alerts cursor page 1' });
    for (let i = 1; ; i++) {
      exp.push(...er.data);
      if (!er.pagination.has_more || i >= 5) break;
      er = await api(`/reports/expiry-alerts?days=365&limit=100&cursor=${encodeURIComponent(er.pagination.next_cursor)}`, tokens.admin,
        i === 4 ? { timed: 'expiry-alerts cursor page 5' } : undefined);
    }
    assertSameSequence(exp.map((x) => x.id), legacy.data.slice(0, exp.length).map((x) => x.id), 'expiry alerts');
    if (exp.length < 500) assert.equal(exp.length, legacy.data.length);

    const sum = await api('/predictions/summary', tokens.manager);
    const { rows: pred } = await walkCursor('/predictions/products?risk=normal&limit=500', tokens.manager);
    assert.equal(pred.length, sum.data.by_risk.normal);
    assert.equal(new Set(pred.map((x) => `${x.product_id}|${x.location_id}`)).size, pred.length);

    const today = new Date().toISOString().slice(0, 10);
    const mvSql = (await q(`select id, name from ${A}.products where is_active order by name, id limit 300`));
    const seen = [];
    let r = await api(`/reports/inventory-movement?from_date=2026-01-01&to_date=${today}&limit=100`, tokens.admin);
    for (let i = 0; i < 3; i++) {
      seen.push(...r.data.rows.map((x) => x.name));
      r = await api(`/reports/inventory-movement?from_date=2026-01-01&to_date=${today}&limit=100&cursor=${encodeURIComponent(r.pagination.next_cursor)}`, tokens.admin);
    }
    assert.deepEqual(seen, mvSql.map((x) => x.name));
  });

  await tt('cursor: edge cases — empty, last page, tampered, wrong list, other tenant, filter change', async () => {
    const empty = await api('/products?search=__no_such_product__&limit=50', tokens.admin);
    assert.deepEqual(empty.data, []);
    assert.deepEqual(empty.pagination, { limit: 50, next_cursor: null, has_more: false });
    assert.equal(empty.meta.total, 0);

    const exactly = await api('/categories?limit=50', tokens.admin); // 30 rows < limit
    assert.equal(exactly.data.length, 30);

    const p1 = await api('/products?limit=5', tokens.admin);
    const c = p1.pagination.next_cursor;
    const status = async (path, token = tokens.admin) =>
      (await fetch(`${BASE}${path}`, { headers: { Authorization: `Bearer ${token}` } })).status;
    assert.equal(await status(`/products?limit=5&cursor=${c.slice(0, -2)}xx`), 400, 'tampered signature');
    assert.equal(await status(`/transactions?limit=5&cursor=${encodeURIComponent(c)}`), 400, 'cursor from another list');
    assert.equal(await status(`/products?limit=5&sort=name&cursor=${encodeURIComponent(c)}`), 400, 'cursor from another sort');
    // A cursor only encodes a position; tenant scope comes from the token, so
    // tenant B replaying tenant A's cursor still sees only tenant B rows.
    const b = await api(`/products?limit=200&cursor=${encodeURIComponent(c)}`, tokens.adminB);
    const aIds = new Set((await q(`select id::text from ${A}.products`)).map((x) => x.id));
    assert.ok(b.data.every((x) => !aIds.has(x.id)));
    // Filter changed mid-scroll (client should reset; server stays correct):
    const f = await api(`/products?limit=5&category_id=${(await q(`select id from ${A}.categories order by name limit 1`))[0].id}&cursor=${encodeURIComponent(c)}`, tokens.admin);
    assert.ok(f.data.length <= 5);
    // Last page reached exactly at a page boundary: 30 categories, limit 10.
    let r = await api('/products?limit=7&search=Product%2000001', tokens.admin);
    while (r.pagination.has_more) r = await api(`/products?limit=7&search=Product%2000001&cursor=${encodeURIComponent(r.pagination.next_cursor)}`, tokens.admin);
    assert.equal(r.pagination.next_cursor, null);
  });

  await tt('performance: deep OFFSET (before) vs cursor (after) at the same position', async () => {
    const { encodeCursor } = require('../src/utils/keyset');
    const time = async (path) => {
      let best = Infinity;
      for (let i = 0; i < 3; i++) {
        const t0 = performance.now();
        const r = await fetch(`${BASE}${path}`, { headers: { Authorization: `Bearer ${tokens.admin}` } });
        await r.json();
        best = Math.min(best, performance.now() - t0);
      }
      return Math.round(best);
    };
    const at = async (sql, pos, keysFn) => (await q(`${sql} offset ${pos} limit 1`))[0] && keysFn((await q(`${sql} offset ${pos} limit 1`))[0]);
    const cases = [
      {
        name: 'transactions', limit: 50, total: N_TX,
        sql: `select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') ts, id::text from ${A}.stock_transactions order by created_at desc, id desc`,
        path: (o) => `/transactions?limit=50${o}`, sortId: 'transactions', keys: (r) => [r.ts, r.id],
      },
      {
        name: 'products', limit: 50, total: N_PRODUCTS - N_PRODUCTS / 50,
        sql: `select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') ts, id::text from ${A}.products where is_active order by created_at desc, id desc`,
        path: (o) => `/products?limit=50${o}`, sortId: 'products:newest', keys: (r) => [r.ts, r.id],
      },
      {
        name: 'audit', limit: 50, total: N_AUDIT,
        sql: `select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') ts, id::text from ${A}.audit_log order by created_at desc, id desc`,
        path: (o) => `/audit?limit=50${o}`, sortId: 'audit', keys: (r) => [r.ts, r.id],
      },
      {
        name: 'current-stock', limit: 50, total: null,
        sql: `select p.name pn, l.name ln, s.id::text from ${A}.stock s join ${A}.products p on p.id = s.product_id join ${A}.locations l on l.id = s.location_id order by p.name, l.name, s.id`,
        path: (o) => `/reports/current-stock?limit=50${o}`, sortId: 'current_stock', keys: (r) => [r.pn, r.ln, r.id],
      },
    ];
    const perf = [];
    for (const c of cases) {
      const total = c.total ?? (await q(`select count(*)::int n from ${A}.stock`))[0].n;
      const pos = Math.floor((total * 0.95) / c.limit) * c.limit; // ~95% deep
      const prev = await at(c.sql, pos - 1, c.keys);
      const cursor = encodeCursor(c.sortId, prev);
      const offsetMs = await time(c.path(`&page=${pos / c.limit + 1}`));
      const cursorMs = await time(c.path(`&cursor=${encodeURIComponent(cursor)}`));
      const firstMs = await time(c.path(''));
      // Same rows either way:
      const a = await api(c.path(`&page=${pos / c.limit + 1}`), tokens.admin);
      const b = await api(c.path(`&cursor=${encodeURIComponent(cursor)}`), tokens.admin);
      assert.deepEqual(b.data.map((x) => x.id), a.data.map((x) => x.id), `${c.name}: cursor page == offset page`);
      perf.push({ list: c.name, rows: total, depth: pos, first_page_ms: firstMs, deep_offset_ms: offsetMs, deep_cursor_ms: cursorMs });
    }
    t.diagnostic(`PERF ${JSON.stringify(perf)}`);

    // Execution plans for the transactions feed at that depth.
    const deep = Math.floor(N_TX * 0.95);
    const [row] = await q(`select created_at, id from ${A}.stock_transactions order by created_at desc, id desc offset ${deep - 1} limit 1`);
    const plan = async (sql, params) => (await q(`explain (analyze, buffers, format json) ${sql}`, params))[0]['QUERY PLAN'][0];
    const summarize = (pl) => ({
      exec_ms: Math.round(pl['Execution Time'] * 100) / 100,
      top: pl.Plan['Node Type'],
      scan: JSON.stringify(pl.Plan).match(/"Node Type":"(Index[^"]*Scan|Seq Scan)"/)?.[1],
      index: JSON.stringify(pl.Plan).match(/"Index Name":"([^"]+)"/)?.[1] || null,
      rows_read: (JSON.stringify(pl.Plan).match(/"Actual Rows":(\d+)/g) || []).map((x) => Number(x.split(':')[1])).reduce((m, x) => Math.max(m, x), 0),
    });
    const before = summarize(await plan(`select * from ${A}.stock_transactions t order by t.created_at desc, t.id desc limit 51 offset ${deep}`));
    const after = summarize(await plan(
      `select b.* from (select t.* from ${A}.stock_transactions t) b where (b.created_at, b.id) < ($1::timestamptz, $2::uuid) order by b.created_at desc, b.id desc limit 51`,
      [row.created_at, row.id]));
    t.diagnostic(`PLAN transactions depth=${deep} BEFORE(offset)=${JSON.stringify(before)} AFTER(cursor)=${JSON.stringify(after)}`);
    assert.ok(after.rows_read <= 51, 'cursor reads only the page, not the skipped rows');
  });

  // ── standardized API pagination (BACKENDAPI spec) ───────────────────────
  const today0 = new Date().toISOString().slice(0, 10);
  const LIST_ENDPOINTS = [
    ['/products', 'admin'], ['/products?sort=name', 'admin'], ['/transactions', 'admin'], ['/audit', 'admin'],
    ['/transfers', 'admin'], ['/product-requests', 'admin'], ['/notifications', 'admin'], ['/team', 'admin'],
    ['/stock', 'admin'], ['/stock/low', 'admin'], ['/reports/current-stock', 'admin'], ['/reports/expiry-alerts?days=365', 'admin'],
    [`/reports/inventory-movement?from_date=2026-01-01&to_date=${today0}`, 'admin'], ['/predictions/products', 'manager'],
    ['/racks', 'admin'], ['/bins', 'admin'], ['/categories', 'admin'], ['/locations', 'admin'], ['/clusters', 'admin'],
    ['/routing-rules', 'admin'], ['/cluster-relationships', 'admin'], ['/admin/companies', 'superAdmin'],
  ];

  await tt('standard: every list endpoint returns { success, data, pagination{limit,next_cursor,has_more} } and pages via next_cursor', async () => {
    for (const [path, who] of LIST_ENDPOINTS) {
      const sep = path.includes('?') ? '&' : '?';
      const r = await api(`${path}${sep}limit=5`, tokens[who]);
      assert.equal(r.success, true, path);
      const rows = Array.isArray(r.data) ? r.data : r.data.rows;
      assert.ok(Array.isArray(rows), `${path}: data is a list`);
      assert.deepEqual(Object.keys(r.pagination).sort(), ['has_more', 'limit', 'next_cursor'], path);
      assert.equal(r.pagination.limit, 5, path);
      assert.ok(rows.length <= 5, path);
      assert.equal(r.pagination.has_more, r.pagination.next_cursor !== null, path);
      if (r.pagination.has_more) {
        const r2 = await api(`${path}${sep}limit=5&cursor=${encodeURIComponent(r.pagination.next_cursor)}`, tokens[who]);
        const rows2 = Array.isArray(r2.data) ? r2.data : r2.data.rows;
        const key = (x) => x.id ?? (x.product_id ? `${x.product_id}|${x.location_id}` : x.item_code);
        const first = new Set(rows.map(key));
        assert.ok(rows2.length > 0 && rows2.every((x) => !first.has(key(x))), `${path}: page 2 continues without overlap`);
      }
    }
  });

  await tt('standard: config lists keep their legacy full response and also page by cursor', async () => {
    const lists = [
      ['/categories', `select id from ${A}.categories order by name, id`, 'admin'],
      ['/locations', `select id from ${A}.locations order by name, id`, 'admin'],
      ['/team', `select id from ${A}.admin_users order by created_at, id`, 'admin'],
      [`/admin/companies/${A}/admins`, `select id from ${A}.admin_users order by created_at, id`, 'superAdmin'],
    ];
    for (const [path, sql, who] of lists) {
      const expected = (await q(sql)).map((x) => x.id);
      const legacy = await api(path, tokens[who]);
      assert.equal(legacy.pagination, undefined, `${path}: legacy shape unchanged`);
      assert.deepEqual(legacy.data.map((x) => x.id), expected, `${path}: legacy order unchanged`);
      const { rows } = await walkCursor(`${path}?limit=7`, tokens[who]);
      assertSameSequence(rows.map((x) => x.id), expected, `${path} cursor`);
    }
    for (const u of (await api(`/admin/companies/${A}/admins?limit=3`, tokens.superAdmin)).data) {
      assert.ok(!('password_hash' in u), 'password_hash never returned');
    }
    const { rows: comps } = await walkCursor('/admin/companies?limit=1&search=pagtest', tokens.superAdmin);
    assert.equal(comps.length, 2);
    assert.ok(comps.every((c) => c.admin_email), 'primary admin still attached on cursor pages');
  });

  await tt('standard: rack/bin pickers page ACTIVE rows past 200 (active=true filter)', async () => {
    await q(`update ${A}.racks set is_active = false where code like 'R-00_5'`); // a few inactive
    const loc = ids[A].locs[0];
    const expected = (await q(`select r.id from ${A}.racks r join ${A}.locations l on l.id = r.location_id where r.location_id = $1 and r.is_active order by l.name, r.code, r.id`, [loc])).map((x) => x.id);
    const { rows } = await walkCursor(`/racks?location_id=${loc}&active=true&limit=50`, tokens.admin);
    assertSameSequence(rows.map((x) => x.id), expected, 'active racks of one warehouse');
    assert.ok(rows.every((r) => r.is_active));
    const rack = (await q(`select rack_id from ${A}.bins limit 1`))[0].rack_id;
    const bins = await walkCursor(`/bins?rack_id=${rack}&active=true&limit=1`, tokens.admin);
    assert.equal(bins.rows.length, (await q(`select count(*)::int n from ${A}.bins where rack_id = $1 and is_active`, [rack]))[0].n);
  });

  await tt('standard: page-size edge cases and limit validation', async () => {
    // fewer than the page size
    const few = await api('/categories?limit=50', tokens.admin);
    assert.equal(few.data.length, 30);
    assert.deepEqual([few.pagination.has_more, few.pagination.next_cursor], [false, null]);
    // exactly the page size -> no phantom next page
    const exact = await api('/categories?limit=30', tokens.admin);
    assert.equal(exact.data.length, 30);
    assert.equal(exact.pagination.has_more, false);
    // one more than the page size -> exactly one row on page 2
    const p1 = await api('/categories?limit=29', tokens.admin);
    assert.equal(p1.pagination.has_more, true);
    const p2 = await api(`/categories?limit=29&cursor=${encodeURIComponent(p1.pagination.next_cursor)}`, tokens.admin);
    assert.equal(p2.data.length, 1);
    assert.equal(p2.pagination.has_more, false);
    // default 50, max 200
    assert.equal((await api('/products', tokens.admin)).pagination.limit, 50);
    const max = await api('/products?limit=201', tokens.admin);
    assert.equal(max.pagination.limit, 200);
    assert.equal(max.data.length, 200);
    // invalid limits -> 400 with a clear message
    for (const bad of ['0', '-1', 'abc', '1.5']) {
      const res = await fetch(`${BASE}/products?limit=${bad}`, { headers: { Authorization: `Bearer ${tokens.admin}` } });
      assert.equal(res.status, 400, `limit=${bad}`);
      assert.match((await res.json()).error, /limit must be a whole number between 1 and 200/);
    }
  });

  await tt('standard: authentication, RBAC and warehouse restrictions run before any paginated query', async () => {
    const status = async (path, token) => (await fetch(`${BASE}${path}`, token ? { headers: { Authorization: `Bearer ${token}` } } : {})).status;
    assert.equal(await status('/products?limit=5'), 401, 'no token');
    assert.equal(await status('/products?limit=5', 'not-a-jwt'), 401, 'bad token');
    assert.equal(await status('/audit?limit=5', tokens.staff), 403, 'audit is admin-only');
    assert.equal(await status('/routing-rules?limit=5', tokens.manager), 403, 'routing rules are admin-only');
    assert.equal(await status('/admin/companies?limit=5', tokens.admin), 403, 'tenant admin is not super admin');
    assert.equal(await status('/products?limit=5', tokens.superAdmin), 403, 'super admin cannot read tenant data');
    // A cursor taken by an admin cannot widen a staff member's warehouse scope.
    const adminPage = await api('/stock?limit=5', tokens.admin);
    const staffRows = await walkCursor(`/stock?limit=200&location_id=${ids[A].locs[1]}`, tokens.staff);
    assert.ok(staffRows.rows.every((x) => x.location_id === ids[A].locs[0]), 'staff pinned to own warehouse');
    const replay = await api(`/stock?limit=200&cursor=${encodeURIComponent(adminPage.pagination.next_cursor)}`, tokens.staff);
    assert.ok(replay.data.every((x) => x.location_id === ids[A].locs[0]), 'replayed cursor still scoped');
    // viewer reads are allowed (read-only role)
    assert.equal(await status('/products?limit=5', tokens.viewer), 200);
  });

  await tt('standard: updates during a cursor walk cause no duplicates or gaps; offset can be switched off', async () => {
    const expected = (await q(`select s.id from ${A}.stock s join ${A}.products p on p.id = s.product_id join ${A}.locations l on l.id = s.location_id order by p.name, l.name, s.id`)).map((x) => x.id);
    let bumped = 0;
    const { rows } = await walkCursor('/stock?limit=500', tokens.admin, {
      onPage: async (n) => {
        if (n % 20 === 0) { // concurrent stock movements (quantity updates) while paging
          await q(`update ${A}.stock set quantity = quantity + 1 where id in (select id from ${A}.stock order by random() limit 200)`);
          bumped++;
        }
      },
    });
    assert.ok(bumped > 0);
    assertSameSequence(rows.map((x) => x.id), expected, 'stock walk under concurrent updates');

    process.env.PAGINATION_ALLOW_OFFSET = 'false';
    try {
      const res = await fetch(`${BASE}/products?page=3&limit=10`, { headers: { Authorization: `Bearer ${tokens.admin}` } });
      assert.equal(res.status, 400, 'page-number paging rejected when disabled');
      const ok1 = await api('/products?page=1&limit=10', tokens.admin);
      await api(`/products?limit=10&cursor=${encodeURIComponent(ok1.pagination.next_cursor)}`, tokens.admin);
    } finally {
      delete process.env.PAGINATION_ALLOW_OFFSET;
    }
  });

  t.diagnostic(`TIMINGS ${JSON.stringify(timings)}`);
});

test.after(async () => {
  if (!pool) return;
  if (!process.env.PAGINATION_TEST_KEEP) {
    for (const s of [A, B]) {
      await pool.query(`drop schema if exists ${s} cascade`).catch(() => {});
      await pool.query('delete from public.tenant_user_index where schema_name = $1', [s]).catch(() => {});
      await pool.query('delete from public.companies where schema_name = $1', [s]).catch(() => {});
    }
  }
  await pool.end();
});
