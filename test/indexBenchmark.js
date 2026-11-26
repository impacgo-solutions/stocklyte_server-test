'use strict';
// Index benchmark for StockLyte's real query shapes (NOT part of `npm test`).
//
// Seeds an isolated tenant schema `idxbench` on a TEST database, runs
// EXPLAIN (ANALYZE, BUFFERS) for every hot query BEFORE and AFTER each
// candidate index, and prints execution time, buffers, rows read, plan shape
// and the index's size. Used to decide which indexes migrations/038 creates.
//
//   INDEX_BENCH_DATABASE_URL=postgres://postgres@localhost:55432/stocklyte_pagtest \
//   node test/indexBenchmark.js [--keep]
//
// SAFETY: refuses database names without "test"; only creates/drops the
// `idxbench` schema (and its public.companies row).
const { Pool } = require('pg');

const URL_ = process.env.INDEX_BENCH_DATABASE_URL;
if (!URL_) { console.error('INDEX_BENCH_DATABASE_URL not set'); process.exit(2); }
if (!/test/i.test(new URL(URL_).pathname)) { console.error('Refusing: database name must contain "test"'); process.exit(2); }
process.env.DATABASE_URL = URL_;
process.env.PGSSL = 'disable';
const S = 'idxbench';
const N_PRODUCTS = Number(process.env.BENCH_PRODUCTS) || 100000;
const N_TX = Number(process.env.BENCH_TX) || 1000000;
const N_WH = 10;

const pool = new Pool({ connectionString: URL_ });
const q = (sql, p) => pool.query(sql, p).then((r) => r.rows);

async function seed() {
  const { createTenantSchema } = require('../src/utils/tenantProvisioning');
  await q(`drop schema if exists ${S} cascade`);
  await q('delete from public.companies where schema_name = $1', [S]);
  await createTenantSchema(S);
  await q(`insert into public.companies (name, schema_name, subscription_status) values ($1, $1, 'active')`, [S]);
  const c = await pool.connect();
  try {
    await c.query(`set search_path to ${S}, public`);
    await c.query('set session_replication_role = replica');
    const admin = (await c.query(`insert into admin_users (id, email, full_name, role) values (gen_random_uuid(), 'a@b.test', 'A', 'admin') returning id`)).rows[0].id;
    await c.query(`insert into categories (name) select 'Cat ' || g from generate_series(1, 40) g`);
    await c.query(`insert into locations (name) select 'WH ' || lpad(g::text, 2, '0') from generate_series(1, ${N_WH}) g`);
    await c.query(
      `insert into products (name, sku, barcode, category_id, unit, is_active, created_at)
       select 'Product ' || lpad(g::text, 6, '0'), 'SKU-' || g, '890' || lpad(g::text, 10, '0'),
              (select id from categories order by name offset (g % 40) limit 1), 'pcs', g % 50 <> 0,
              timestamptz '2026-01-01' + g * interval '1 minute'
       from generate_series(1, ${N_PRODUCTS}) g`);
    // Each product stocked at 3 of the 10 warehouses.
    await c.query(
      `with p as (select id, row_number() over (order by name) rn from products), l as (select id, row_number() over (order by name) - 1 rn from locations)
       insert into stock (product_id, location_id, quantity)
       select p.id, l.id, (p.rn * 7 + l.rn) % 60 from p join l on l.rn in (p.rn % ${N_WH}, (p.rn + 3) % ${N_WH}, (p.rn + 6) % ${N_WH})`);
    // Transactions spread over 365 days and 10 warehouses; 1% damage types; 5% 'in' carry an expiry.
    await c.query(
      `with p as (select id, row_number() over (order by name) - 1 rn from products),
            l as (select array_agg(id order by name) a from locations)
       insert into stock_transactions (product_id, transaction_type, quantity, from_location_id, to_location_id, performed_by, created_at, expiry_date)
       select p.id,
              case when g % 100 = 0 then 'damage' else (array['in','out','transfer','adjustment'])[1 + g % 4] end,
              1 + g % 9,
              case when g % 4 in (1, 2) then l.a[1 + g % ${N_WH}] end,
              case when g % 4 in (0, 2, 3) then l.a[1 + (g + (g % 4 = 2)::int) % ${N_WH}] end,
              $1::uuid,
              now() - (g * interval '31.5 seconds'),
              case when g % 4 = 0 and g % 20 = 0 then current_date + (g % 400) - 30 end
       from generate_series(1, ${N_TX}) g, l join p on true
       where p.rn = g % ${N_PRODUCTS}`, [admin]);
    await c.query(
      `with l as (select array_agg(id order by name) a from locations)
       insert into transfers (id, transfer_number, source_location_id, destination_location_id, status, reason, created_at, requested_by)
       select gen_random_uuid(), 'T' || g, l.a[1 + g % ${N_WH}], l.a[1 + (g + 1) % ${N_WH}],
              (array['draft','requested','approved','in_transit','received','received','received','cancelled'])[1 + g % 8], 'x',
              now() - g * interval '7 minutes', $1
       from generate_series(1, 100000) g, l`, [admin]);
    await c.query(
      `with l as (select array_agg(id order by name) a from locations), p as (select array_agg(id) a from (select id from products limit 1000) x)
       insert into product_requests (product_id, source_location_id, quantity, status, requested_by, created_at)
       select p.a[1 + g % 1000], l.a[1 + g % ${N_WH}], 1,
              (array['requested','assigned','accepted','fulfilled','fulfilled','fulfilled','rejected','cancelled'])[1 + g % 8], $1,
              now() - g * interval '7 minutes'
       from generate_series(1, 100000) g, l, p`, [admin]);
    await c.query(
      `insert into notifications (user_id, type, message, is_read, created_at)
       select $1, 'low_stock', 'n', g % 50 <> 0, now() - g * interval '1 minute' from generate_series(1, 200000) g`, [admin]);
    await c.query(
      `insert into audit_log (table_name, record_id, action, performed_by, created_at)
       select (array['stock','products','transfers','product_requests','stock_transactions'])[1 + g % 5], gen_random_uuid(),
              (array['insert','update','delete'])[1 + g % 3], $1, now() - g * interval '20 seconds'
       from generate_series(1, 300000) g`, [admin]);
    await c.query('set session_replication_role = origin');
    await c.query('analyze');
    return { admin };
  } finally {
    c.release();
  }
}

async function explain(sql, params = []) {
  const c = await pool.connect();
  try {
    await c.query(`set search_path to ${S}, public`);
    await c.query(sql.replace(/^/, 'explain (analyze, buffers, format json) '), params); // warm
    const runs = [];
    for (let i = 0; i < 3; i++) runs.push((await c.query(`explain (analyze, buffers, format json) ${sql}`, params)).rows[0]['QUERY PLAN'][0]);
    const best = runs.sort((a, b) => a['Execution Time'] - b['Execution Time'])[0];
    const flat = [];
    (function walk(n) { flat.push(n); (n.Plans || []).forEach(walk); })(best.Plan);
    return {
      ms: Math.round(best['Execution Time'] * 100) / 100,
      buffers: (best.Plan['Shared Hit Blocks'] || 0) + (best.Plan['Shared Read Blocks'] || 0),
      rows_read: flat.filter((n) => /Scan/.test(n['Node Type'])).reduce((s, n) => s + (n['Actual Rows'] || 0) * (n['Actual Loops'] || 1) + (n['Rows Removed by Filter'] || 0) * (n['Actual Loops'] || 1), 0),
      plan: [...new Set(flat.filter((n) => /Scan/.test(n['Node Type'])).map((n) => `${n['Node Type']}${n['Index Name'] ? `(${n['Index Name']})` : `(${n['Relation Name'] || ''})`}`))].join(' + '),
    };
  } finally {
    c.release();
  }
}

(async () => {
  const t0 = Date.now();
  const { admin } = await seed();
  console.log(`seeded ${S} in ${Math.round((Date.now() - t0) / 1000)}s: ${N_PRODUCTS} products, ${N_TX} transactions`);
  const [wh] = await q(`select id from ${S}.locations order by name offset 3 limit 1`);
  const L = wh.id;
  const [deepTx] = await q(`select created_at, id from ${S}.stock_transactions where from_location_id = $1 or to_location_id = $1 order by created_at desc, id desc offset 50000 limit 1`, [L]);
  const today = new Date().toISOString().slice(0, 10);

  // query shapes taken from src/routes/* (keyset wrapper as in utils/keyset.js)
  const Q = {
    'barcode scan: SKU fallback lower(sku)': [`select * from products where lower(sku) = lower($1) and is_active`, ['SKU-77777']],
    'barcode scan: barcode = any(variants)': [`select * from products where barcode = any($1) and is_active`, [['8900000077777', '08900000077777']]],
    'product search ILIKE %term%': [`select b.* from (select p.* from products p where p.is_active and (p.name ilike $1 or p.sku ilike $1 or p.barcode ilike $1)) b order by b.created_at desc, b.id desc limit 51`, ['%07777%']],
    'product history (detail screen)': [`select * from stock_transactions where product_id = (select id from products order by name offset 500 limit 1) order by created_at desc, id desc limit 5`],
    'tx feed, manager warehouse scope p1': [`select b.* from (select t.* from stock_transactions t where (t.from_location_id = $1 or t.to_location_id = $1)) b order by b.created_at desc, b.id desc limit 51`, [L]],
    'tx feed, manager warehouse scope deep cursor': [`select b.* from (select t.* from stock_transactions t where (t.from_location_id = $1 or t.to_location_id = $1)) b where b.created_at <= $2 and (b.created_at, b.id) < ($2, $3) order by b.created_at desc, b.id desc limit 51`, [L, deepTx.created_at, deepTx.id]],
    'tx feed, damage types (damaged report)': [`select b.* from (select t.* from stock_transactions t where t.transaction_type = any($1)) b order by b.created_at desc, b.id desc limit 51`, [['damage', 'damage_restore', 'damage_writeoff']]],
    'tx feed, date range 1 week + warehouse': [`select b.* from (select t.* from stock_transactions t where t.created_at >= now() - interval '37 days' and t.created_at < now() - interval '30 days' and (t.from_location_id = $1 or t.to_location_id = $1)) b order by b.created_at desc, b.id desc limit 51`, [L]],
    'dashboard recent 10 (manager)': [`select * from stock_transactions t where t.from_location_id = $1 or t.to_location_id = $1 order by t.created_at desc limit 10`, [L]],
    'expiry alerts: products with expiring lots': [`select distinct e.product_id from stock_transactions e where e.transaction_type = 'in' and e.expiry_date is not null and e.expiry_date <= $1`, [today]],
    'transfers, manager scope p1': [`select b.* from (select t.* from transfers t where (t.source_location_id = $1 or t.destination_location_id = $1)) b order by b.created_at desc, b.id desc limit 51`, [L]],
    'transfers, status=requested p1': [`select b.* from (select t.* from transfers t where t.status = 'requested') b order by b.created_at desc, b.id desc limit 51`],
    'product requests, status=requested p1': [`select b.* from (select pr.* from product_requests pr where pr.status = 'requested') b order by b.created_at desc, b.id desc limit 51`],
    'product requests, warehouse scope p1': [`select b.* from (select pr.* from product_requests pr where pr.source_location_id = $1 or pr.current_target_location_id = $1) b order by b.created_at desc, b.id desc limit 51`, [L]],
    'notifications unread badge count': [`select count(*) from notifications where user_id = $1 and is_read = false`, [admin]],
    'audit filtered by table p1': [`select b.* from (select a.* from audit_log a where a.table_name = 'stock') b order by b.created_at desc, b.id desc limit 51`],
    'stock/low for one warehouse': [`select s.* from stock s join products p on p.id = s.product_id where p.is_active and s.location_id = $1 and (s.quantity - s.reserved_quantity) <= coalesce(p.low_stock_threshold, 10)`, [L]],
  };

  // Candidate indexes (from the audit). Only those that measurably help are
  // kept in migrations/038_index_optimization.sql.
  const C = {
    products_lower_sku_idx: `create index products_lower_sku_idx on ${S}.products (lower(sku))`,
    stock_transactions_expiry_idx: `create index stock_transactions_expiry_idx on ${S}.stock_transactions (expiry_date, product_id) where transaction_type = 'in' and expiry_date is not null`,
    notifications_user_unread_idx: `create index notifications_user_unread_idx on ${S}.notifications (user_id) where is_read = false`,
    transfers_status_created_idx: `create index transfers_status_created_idx on ${S}.transfers (status, created_at desc, id desc)`,
    product_requests_status_created_idx: `create index product_requests_status_created_idx on ${S}.product_requests (status, created_at desc, id desc)`,
    audit_log_table_created_idx: `create index audit_log_table_created_idx on ${S}.audit_log (table_name, created_at desc, id desc)`,
  };

  const before = {};
  for (const [k, [sql, p]] of Object.entries(Q)) before[k] = await explain(sql, p || []);
  const sizes = {};
  for (const [name, ddl] of Object.entries(C)) {
    await q(ddl);
    sizes[name] = (await q(`select pg_size_pretty(pg_relation_size($1::regclass)) s`, [`${S}.${name}`]))[0].s;
  }
  await q(`analyze ${S}.products; analyze ${S}.stock_transactions; analyze ${S}.notifications; analyze ${S}.transfers; analyze ${S}.product_requests; analyze ${S}.audit_log`);
  const after = {};
  for (const [k, [sql, p]] of Object.entries(Q)) after[k] = await explain(sql, p || []);

  console.log('\nQUERY | before ms | after ms | before rows read | after rows read | before buffers | after buffers | before plan | after plan');
  for (const k of Object.keys(Q)) {
    const b = before[k]; const a = after[k];
    console.log([k, b.ms, a.ms, b.rows_read, a.rows_read, b.buffers, a.buffers, b.plan, a.plan].join(' | '));
  }
  console.log('\nCANDIDATE INDEX SIZES', JSON.stringify(sizes));
  const tsize = await q(`select relname, pg_size_pretty(pg_relation_size(c.oid)) t, pg_size_pretty(pg_indexes_size(c.oid)) i from pg_class c where relnamespace = $1::regnamespace and relname in ('products','stock_transactions','transfers','product_requests','notifications','audit_log') order by 1`, [S]);
  console.log('TABLE / ALL-INDEX SIZES', JSON.stringify(tsize));
  if (!process.argv.includes('--keep')) {
    await q(`drop schema ${S} cascade`);
    await q('delete from public.companies where schema_name = $1', [S]);
  }
  await pool.end();
})().catch(async (e) => { console.error(e); await pool.end(); process.exit(1); });
