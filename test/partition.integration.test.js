'use strict';
// Partitioning kit (migrations/proposed/040) end-to-end on a LOCAL throwaway
// database: real API (src/index.js), real tenant provisioning, real data.
//
//   PART_TEST_DATABASE_URL=postgres://postgres@localhost:55432/stocklyte_pagtest \
//   node --test --test-force-exit test/partition.integration.test.js
//
// Proves, for a tenant converted to a partitioned stock_transactions:
//   * every API that reads transactions returns IDENTICAL responses
//     (cursor pages walked to the end, reports, exports CSV, predictions…)
//   * writes keep working during and after the conversion; none are lost
//   * partition pruning happens for date-bounded queries
//   * future-partition maintenance, DEFAULT-partition safety net + repair
//   * tenant isolation (other tenants untouched; ids not visible cross-tenant)
//   * new tenants match a partitioned template
//   * rollback restores the original table with every row, including rows
//     written after the conversion
//
// SAFETY: refuses database names without "test" and the shared TEST/production
// databases; creates/drops only parttest_* schemas; restores the template.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { seedTenant } = require('./helpers/seed');

const DB_URL = process.env.PART_TEST_DATABASE_URL;
const SKIP = !DB_URL ? 'PART_TEST_DATABASE_URL not set' : false;
const PORT = 44000 + Math.floor(Math.random() * 900);
const BASE = `http://127.0.0.1:${PORT}/api/v1`;
const A = 'parttest_a'; // converted
const B = 'parttest_b'; // stays plain (isolation)
const N = 'parttest_new'; // provisioned while the template is partitioned

if (DB_URL) {
  const db = new URL(DB_URL).pathname.slice(1);
  if (!/test/i.test(db) || /^stocklyte_(test|production)$/.test(db)) throw new Error(`Refusing database ${db}`);
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, PGSSL: 'disable', PORT: String(PORT), NODE_ENV: 'test', DISABLE_TRIAL_CRON: 'true',
    JWT_SECRET: 'part-test-secret', JWT_REFRESH_SECRET: 'part-test-refresh',
    SUPABASE_URL: 'http://127.0.0.1:1', SUPABASE_SERVICE_ROLE_KEY: 'x', SUPABASE_ANON_KEY: 'x',
    RATE_LIMIT_MAX: '1000000', REDIS_ENABLED: 'false',
  });
}

async function call(pathname, token, { method = 'GET', body, text = false } = {}) {
  const res = await fetch(`${BASE}${pathname}`, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: text ? await res.text() : await res.json() };
}

async function walk(pathname, token) {
  const out = [];
  const sep = pathname.includes('?') ? '&' : '?';
  let r = await call(`${pathname}${sep}limit=200`, token);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  for (;;) {
    if (Array.isArray(r.body.data)) out.push(...r.body.data); else out.push(r.body.data); // some reports page an object
    if (!r.body.pagination || !r.body.pagination.has_more) break;
    r = await call(`${pathname}${sep}limit=200&cursor=${encodeURIComponent(r.body.pagination.next_cursor)}`, token);
    assert.equal(r.status, 200);
  }
  return out;
}

test('stock_transactions partitioning kit end-to-end', { skip: SKIP, timeout: 3600000 }, async (t) => {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: DB_URL });
  const q = (sql, p) => pool.query(sql, p).then((r) => r.rows);
  const one = async (sql, p) => (await q(sql, p))[0];
  const { createTenantSchema } = require('../src/utils/tenantProvisioning');
  const { signAccessToken } = require('../src/utils/jwt');

  // Kit functions (CREATE OR REPLACE — idempotent).
  await pool.query(fs.readFileSync(path.join(__dirname, '..', 'migrations', 'proposed', '040_partition_stock_transactions.sql'), 'utf8'));
  // A previous aborted run may have left the template converted.
  if ((await one(`select relkind from pg_class where oid = to_regclass('template.stock_transactions')`)).relkind === 'p') {
    await q(`select public.stocklyte_unpartition_stock_transactions('template')`);
  }
  await q(`drop table if exists template.stock_transactions_legacy, template.stock_transactions_partitioned_rb cascade`);

  for (const s of [A, B, N]) {
    await q(`drop schema if exists ${s} cascade`);
    await q('delete from public.tenant_user_index where schema_name = $1', [s]);
    await q('delete from public.companies where schema_name = $1', [s]);
  }
  for (const s of [A, B]) {
    await createTenantSchema(s);
    await q(`insert into public.companies (name, schema_name, subscription_status) values ($1, $1, 'active')`, [s]);
  }
  const ids = {};
  const client = await pool.connect();
  try {
    ids[A] = await seedTenant(client, A, { products: 400, tx: 20000, audit: 10, users: 3 });
    ids[B] = await seedTenant(client, B, { products: 50, tx: 2000, audit: 10, users: 2 });
  } finally { client.release(); }
  // History over ~3 years (the seed only covers minutes): copies shifted 1 and 2 years back.
  for (const years of [1, 2]) {
    await q(`insert into ${A}.stock_transactions (product_id, transaction_type, quantity, from_location_id, to_location_id, performed_by, created_at, expiry_date)
             select product_id, transaction_type, quantity, from_location_id, to_location_id, performed_by,
                    created_at - make_interval(years => $1) - make_interval(days => (row_number() over (order by id))::int % 300),
                    expiry_date
             from ${A}.stock_transactions where created_at > now() - interval '1 day'`, [years]);
  }
  await q(`analyze ${A}.stock_transactions`);
  const total0 = (await one(`select count(*)::int n from ${A}.stock_transactions`)).n;
  const tok = {
    admin: signAccessToken({ sub: ids[A].adminId, role: 'admin', tenant_schema: A }),
    manager: signAccessToken({ sub: ids[A].managerId, role: 'manager', tenant_schema: A, location_id: ids[A].locs[0] }),
    adminB: signAccessToken({ sub: ids[B].adminId, role: 'admin', tenant_schema: B }),
  };

  require('../src/index');
  for (let i = 0; i < 50; i++) { try { await fetch(`http://127.0.0.1:${PORT}/health`); break; } catch (_) { await new Promise((r) => setTimeout(r, 100)); } }

  const prod = (await one(`select product_id id from ${A}.stock_transactions group by 1 order by count(*) desc limit 1`)).id;
  const someTx = (await one(`select id from ${A}.stock_transactions where created_at < now() - interval '400 days' order by id limit 1`)).id;
  const today = new Date().toISOString().slice(0, 10);
  const yearAgo = new Date(Date.now() - 400 * 864e5).toISOString().slice(0, 10);
  const loc = ids[A].locs[0];

  // Every endpoint that reads stock_transactions (see docs/PARTITIONING.md §4).
  async function snapshot() {
    const s = {};
    s.tx_all = await walk('/transactions', tok.admin);
    s.tx_manager = await walk('/transactions', tok.manager);
    s.tx_loc_range = await walk(`/transactions?location_id=${loc}&from_date=${yearAgo}&to_date=${today}&tz=330`, tok.admin);
    s.tx_product = await walk(`/transactions?product_id=${prod}`, tok.admin);
    s.tx_type = await walk('/transactions?type=out,transfer', tok.admin);
    s.tx_one = (await call(`/transactions/${someTx}`, tok.admin)).body;
    s.tx_summary = (await call('/transactions/summary', tok.admin)).body;
    s.tx_summary_range = (await call(`/transactions/summary?from_date=${yearAgo}&to_date=${today}&tz=330`, tok.admin)).body;
    s.rep_summary = (await call('/reports/summary', tok.admin)).body;
    s.rep_summary_mgr = (await call('/reports/summary', tok.manager)).body;
    s.rep_movement = (await call(`/reports/stock-movement?from_date=${yearAgo}&to_date=${today}&tz=330`, tok.admin)).body;
    s.rep_expiry = await walk('/reports/expiry-alerts?days=365', tok.admin);
    s.rep_product = (await call(`/reports/product/${prod}?period=all`, tok.admin)).body;
    s.rep_inv_mv = await walk(`/reports/inventory-movement?from_date=${yearAgo}&to_date=${today}&tz=330`, tok.admin);
    s.rep_inv_sum = (await call(`/reports/inventory-movement/summary?from_date=${yearAgo}&to_date=${today}&tz=330`, tok.admin)).body;
    // Legacy CSV orders by created_at only (no id tie-break) → rows sharing a
    // timestamp may come back in any order on ANY table layout: compare as a set.
    const csv = (await call(`/reports/export/csv?from_date=${yearAgo}&to_date=${today}&tz=330`, tok.admin, { text: true })).body.split(String.fromCharCode(10));
    s.rep_csv = [csv[0], ...csv.slice(1).sort()];
    s.low = await walk('/stock/low', tok.admin);
    s.pred = await walk('/predictions/products', tok.admin);
    s.pred_sum = (await call('/predictions/summary', tok.admin)).body;
    s.b_all = await walk('/transactions', tok.adminB);
    return s;
  }
  const strip = (s) => JSON.parse(JSON.stringify(s, (k, v) => (k === 'generated_at' || k === 'timestamp' ? undefined : v)));
  const assertSame = (a, b, label) => {
    for (const k of Object.keys(a)) assert.deepEqual(strip(b[k]), strip(a[k]), `${label}: ${k} differs`);
  };

  const stockBefore = await one(`select quantity from ${A}.stock where product_id = $1 and location_id = $2`, [prod, loc]);
  assert.ok(stockBefore, 'product has stock at the location');
  // Production has RLS enabled on tenant stock_transactions (migration 034); mirror that here.
  await q(`alter table ${A}.stock_transactions enable row level security`);
  const before = await snapshot();
  assert.equal(before.tx_all.length, total0);
  t.diagnostic(`tenant ${A}: ${total0} transactions over ~3 years; ${Object.keys(before).length} API views captured`);

  let converted;
  await t.test('conversion: one transaction, verified totals, concurrent writes wait and are kept', async () => {
    const c = await pool.connect();
    const writes = [];
    try {
      await c.query('begin');
      const conv = c.query(`select public.stocklyte_partition_stock_transactions($1, 'year') r`, [A]);
      // Writes issued DURING the conversion queue behind the lock.
      await new Promise((r) => setTimeout(r, 50));
      for (let i = 0; i < 5; i++) {
        writes.push(call('/stock/adjust', tok.admin, { method: 'POST', body: { product_id: prod, location_id: loc, quantity: 100 + i, note: `during-conversion ${i}` } }));
      }
      converted = (await conv).rows[0].r;
      await c.query('commit');
    } catch (e) { await c.query('rollback').catch(() => {}); throw e; } finally { c.release(); }
    const results = await Promise.all(writes);
    for (const r of results) assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(converted.status, 'converted');
    assert.equal(converted.rows, total0);
    t.diagnostic(`converted: ${JSON.stringify(converted)}`);
    const st = await one(`select c.relkind, (select count(*) from pg_inherits where inhparent = c.oid)::int parts
                          from pg_class c where c.oid = to_regclass('${A}.stock_transactions')`);
    assert.equal(st.relkind, 'p');
    assert.ok(st.parts >= 5, `partitions: ${st.parts}`);
    const n = (await one(`select count(*)::int n from ${A}.stock_transactions where note like 'during-conversion%'`)).n;
    assert.equal(n, 5, 'writes made during the conversion are all present');
    assert.equal((await one(`select count(*)::int n from ${A}.stock_transactions_legacy`)).n, total0, 'legacy table kept intact');
  });

  await t.test('same indexes (names), FKs, checks and RLS flags as before', async () => {
    const idx = async (rel) => (await q(`select c.relname from pg_index i join pg_class c on c.oid = i.indexrelid
                                         where i.indrelid = to_regclass($1) order by 1`, [rel])).map((r) => r.relname);
    const templ = await idx('template.stock_transactions');
    assert.deepEqual(await idx(`${A}.stock_transactions`), templ);
    const fks = async (rel) => (await q(`select conname from pg_constraint where conrelid = to_regclass($1) and contype in ('f','c') order by 1`, [rel])).map((r) => r.conname);
    assert.deepEqual(await fks(`${A}.stock_transactions`), await fks(`${A}.stock_transactions_legacy`));
    const rls = await q(`select c.relname, c.relrowsecurity from pg_class c where c.oid = to_regclass('${A}.stock_transactions')
                         or c.oid in (select inhrelid from pg_inherits where inhparent = to_regclass('${A}.stock_transactions'))`);
    assert.ok(rls.length > 1 && rls.every((r) => r.relrowsecurity), `RLS on parent and every partition: ${JSON.stringify(rls)}`);
    const pk = await one(`select pg_get_constraintdef(oid) d from pg_constraint where conrelid = to_regclass('${A}.stock_transactions') and contype = 'p'`);
    assert.equal(pk.d, 'PRIMARY KEY (id, created_at)');
    // FK still enforced through the partitioned table.
    await assert.rejects(q(`insert into ${A}.stock_transactions (product_id, transaction_type, quantity) values (gen_random_uuid(), 'in', 1)`), /foreign key/);
    await assert.rejects(q(`insert into ${A}.stock_transactions (product_id, transaction_type, quantity) values ($1, 'in', -1)`, [prod]), /check constraint/);
  });

  await t.test('every API returns identical results (cursor pages, reports, CSV, predictions)', async () => {
    // The 5 adjustments made during the conversion are real writes (verified
    // above). Undo them — rows and the stock quantity they set — so the data
    // is exactly what it was before; then EVERY view must match exactly.
    await q(`delete from ${A}.stock_transactions where note like 'during-conversion%'`);
    await q(`update ${A}.stock set quantity = $3 where product_id = $1 and location_id = $2`, [prod, loc, stockBefore.quantity]);
    const after = await snapshot();
    assertSame(before, after, 'after conversion');
  });

  await t.test('partition pruning: date-bounded queries touch only their partitions', async () => {
    const plan = async (sql, p, analyze = false) => JSON.stringify((await one(`explain (${analyze ? 'analyze, ' : ''}format json) ${sql}`, p))['QUERY PLAN']);
    const parts = (s) => new Set(s.match(/stock_transactions_\d{4}\b/g) || []).size;
    const all = (await one(`select count(*)::int n from pg_inherits where inhparent = to_regclass('${A}.stock_transactions')`)).n;
    const p1 = await plan(`select * from ${A}.stock_transactions where created_at >= $1 and created_at < $2`, [`${new Date().getUTCFullYear()}-01-01T00:00:00Z`, `${new Date().getUTCFullYear()}-02-01T00:00:00Z`]);
    assert.equal(parts(p1), 1, p1);
    // now() is STABLE → pruned at executor start: only visible with ANALYZE.
    const p2 = await plan(`select count(*) from ${A}.stock_transactions where created_at >= now() - interval '30 days'`, [], true);
    assert.match(p2, /"Subplans Removed":[1-9]/);
    const yearsScanned = [...new Set((p2.match(/stock_transactions_(\d{4})/g) || []).map((x) => Number(x.slice(-4))))];
    const cutoffYear = new Date(Date.now() - 30 * 864e5).getUTCFullYear();
    assert.ok(yearsScanned.every((y) => y >= cutoffYear), `no past partition scanned: ${yearsScanned}`);
    const p3 = await plan(`select count(*) from ${A}.stock_transactions`);
    assert.ok(parts(p3) >= all - 1, 'no date filter scans every partition (expected)');
  });

  await t.test('writes after conversion land in the current partition; DEFAULT stays empty', async () => {
    const r = await call('/stock/in', tok.admin, { method: 'POST', body: { product_id: prod, location_id: loc, quantity: 3, batch_number: 'PT-1', expiry_date: today } });
    assert.ok([200, 201].includes(r.status), JSON.stringify(r.body));
    const row = await one(`select tableoid::regclass::text t from ${A}.stock_transactions where batch_number = 'PT-1'`);
    assert.equal(row.t, `${A}.stock_transactions_${new Date().getUTCFullYear()}`);
    assert.equal((await one(`select count(*)::int n from ${A}.stock_transactions_default`)).n, 0);
  });

  await t.test('maintenance: future partitions idempotent; DEFAULT safety net + repair; monitoring', async () => {
    assert.equal((await one(`select public.stocklyte_ensure_tx_partitions($1) n`, [A])).n, 1, 'creates the 3rd future year (kit created 2 ahead)');
    assert.equal((await one(`select public.stocklyte_ensure_tx_partitions($1) n`, [A])).n, 0, 'idempotent');
    // Simulate a lapse: newest future partition missing.
    const newest = (await one(`select max(c.relname) n from pg_inherits i join pg_class c on c.oid = i.inhrelid
                                where i.inhparent = to_regclass('${A}.stock_transactions') and c.relname <> 'stock_transactions_default'`)).n;
    await q(`drop table ${A}.${newest}`);
    assert.equal((await one(`select public.stocklyte_ensure_tx_partitions($1) n`, [A])).n, 1);
    // A row outside every range (clock error) is NOT lost: it goes to DEFAULT…
    await q(`insert into ${A}.stock_transactions (product_id, transaction_type, quantity, created_at, note) values ($1, 'in', 1, now() + interval '9 years', 'pt-out-of-range')`, [prod]);
    const rep = await one(`select * from public.stocklyte_tx_partition_report() where schema_name = $1`, [A]);
    assert.equal(Number(rep.default_rows), 1, 'monitoring reports the stray row');
    assert.equal(rep.partition_interval, 'year');
    assert.ok(rep.future_partitions >= 3);
    // …and the controlled repair moves it into its own partition (same id).
    const id = (await one(`select id from ${A}.stock_transactions where note = 'pt-out-of-range'`)).id;
    assert.equal((await one(`select public.stocklyte_move_default_rows($1) n`, [A])).n, 1);
    const moved = await one(`select id, tableoid::regclass::text t from ${A}.stock_transactions where note = 'pt-out-of-range'`);
    assert.equal(moved.id, id);
    assert.match(moved.t, /_\d{4}$/);
    assert.equal((await one(`select count(*)::int n from ${A}.stock_transactions_default`)).n, 0);
    await q(`delete from ${A}.stock_transactions where note = 'pt-out-of-range'`);
  });

  await t.test('tenant isolation: other tenant untouched, ids not visible across tenants', async () => {
    assert.equal((await one(`select relkind from pg_class where oid = to_regclass('${B}.stock_transactions')`)).relkind, 'r');
    const bAll = await walk('/transactions', tok.adminB);
    assert.deepEqual(bAll, before.b_all);
    assert.equal((await call(`/transactions/${someTx}`, tok.adminB)).status, 404);
    assert.equal((await call(`/transactions/${someTx}`, tok.admin)).status, 200);
  });

  await t.test('new tenant provisioned from a partitioned template gets a partitioned table', async () => {
    const r = await one(`select public.stocklyte_partition_stock_transactions('template', 'year') r`);
    assert.equal(r.r.status, 'converted');
    try {
      await createTenantSchema(N);
      const st = await one(`select c.relkind, (select count(*) from pg_inherits where inhparent = c.oid)::int parts
                            from pg_class c where c.oid = to_regclass('${N}.stock_transactions')`);
      assert.equal(st.relkind, 'p');
      assert.ok(st.parts >= 3);
      assert.equal(await one(`select to_regclass('${N}.stock_transactions_legacy') r`).then((x) => x.r), null);
      const fk = await one(`select count(*)::int n from pg_constraint where conrelid = to_regclass('${N}.stock_transactions') and contype = 'f'`);
      assert.equal(fk.n, 8);
    } finally {
      const rb = await one(`select public.stocklyte_unpartition_stock_transactions('template') r`);
      assert.equal(rb.r.status, 'rolled_back');
      await q(`drop table template.stock_transactions_partitioned_rb cascade`);
      await q(`drop schema if exists ${N} cascade`);
    }
    assert.equal((await one(`select relkind from pg_class where oid = to_regclass('template.stock_transactions')`)).relkind, 'r', 'template restored');
  });

  await t.test('rollback: original table back with every row, incl. rows written after conversion', async () => {
    const r = await call('/stock/adjust', tok.admin, { method: 'POST', body: { product_id: prod, location_id: loc, quantity: 77, note: 'after-conversion' } });
    assert.equal(r.status, 200);
    const pre = await snapshot();
    const rb = (await one(`select public.stocklyte_unpartition_stock_transactions($1) r`, [A])).r;
    assert.equal(rb.status, 'rolled_back');
    assert.equal(rb.rows_copied_back, 2, 'the stock-in and the adjustment written after conversion');
    assert.equal((await one(`select relkind from pg_class where oid = to_regclass('${A}.stock_transactions')`)).relkind, 'r');
    const idx = async (rel) => (await q(`select c.relname from pg_index i join pg_class c on c.oid = i.indexrelid where i.indrelid = to_regclass($1) order by 1`, [rel])).map((x) => x.relname);
    assert.deepEqual(await idx(`${A}.stock_transactions`), await idx('template.stock_transactions'), 'original index names restored');
    const post = await snapshot();
    assertSame(pre, post, 'after rollback');
  });

  // Clean up local test schemas.
  for (const s of [A, B]) {
    await q(`drop schema if exists ${s} cascade`);
    await q('delete from public.companies where schema_name = $1', [s]);
  }
  await pool.end();
});
