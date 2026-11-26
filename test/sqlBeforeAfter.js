'use strict';
/**
 * OPTIMIZATION.txt §10 — before/after EXPLAIN (ANALYZE, BUFFERS) of every
 * rewritten query, old SQL vs new SQL, same parameters. READ-ONLY: runs inside
 * a READ ONLY transaction (safe on any database), SELECT statements only.
 *
 *   node test/sqlBeforeAfter.js <database-url> <tenant_schema> [--plans dir]
 *
 * Median of 5 runs (after 1 warm-up) per query; plans of the median run can be
 * saved with --plans.
 */
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

const [url, schema] = process.argv.slice(2);
const PLANS = process.argv.includes('--plans') ? process.argv[process.argv.indexOf('--plans') + 1] : null;
if (!url || !/^[a-z][a-z0-9_]{2,63}$/.test(schema || '')) {
  console.error('usage: node test/sqlBeforeAfter.js <database-url> <tenant_schema> [--plans dir]');
  process.exit(1);
}
const RUNS = 5;
const AVAIL = '(coalesce(s.quantity, 0) - coalesce(s.reserved_quantity, 0))';
const THR = 'coalesce(p.low_stock_threshold, 10)';
const QTY = "case when true and t.transaction_type = 'transfer' and t.from_location_id is null then 0 else t.quantity end";

function walk(n, acc) {
  acc.hit += 0; acc.temp += (n['Temp Read Blocks'] || 0) + (n['Temp Written Blocks'] || 0);
  for (const c of n.Plans || []) walk(c, acc);
  return acc;
}

async function measure(c, sql, params) {
  const runs = [];
  for (let i = 0; i <= RUNS; i++) {
    const { rows } = await c.query(`explain (analyze, buffers, format json) ${sql}`, params);
    const p = rows[0]['QUERY PLAN'][0];
    if (i === 0) continue;
    runs.push({
      exec: p['Execution Time'], plan: p['Planning Time'],
      hit: p.Plan['Shared Hit Blocks'] || 0, read: p.Plan['Shared Read Blocks'] || 0,
      temp: walk(p.Plan, { hit: 0, temp: 0 }).temp, rows: p.Plan['Actual Rows'], json: p,
    });
  }
  runs.sort((a, b) => a.exec - b.exec);
  return runs[Math.floor(runs.length / 2)];
}

(async () => {
  const c = new Client({ connectionString: url });
  await c.connect();
  await c.query('begin transaction read only');
  await c.query("set local statement_timeout = '60s'");
  await c.query(`set local search_path = "${schema}", public`);
  const one = async (s, p) => (await c.query(s, p)).rows[0];
  const now = new Date();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
  const d30 = new Date(Date.now() - 30 * 864e5).toISOString();
  const exp = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
  const prods = (await c.query('select id from products where is_active order by name limit 20')).rows.map((r) => r.id);
  void one;

  const cases = [
    ['Reports · by-category',
      `select p.id as product_id, c.name as category_name, c.color as category_color,
              coalesce((select sum(s.quantity) from stock s where s.product_id = p.id), 0) as total_stock
       from products p left join categories c on c.id = p.category_id where p.is_active = true`,
      `with ps as (select s.product_id, sum(s.quantity) as q from stock s group by s.product_id)
       select coalesce(c.name, 'Uncategorized') as category, coalesce(min(c.color), '#14B8A6') as color,
              coalesce(sum(ps.q), 0)::float8 as total_stock, count(*)::int as product_count
       from products p left join categories c on c.id = p.category_id left join ps on ps.product_id = p.id
       where p.is_active = true group by 1`, []],
    ['Reports · by-location',
      'select s.quantity, l.id as location_id, l.name as location_name from stock s join locations l on l.id = s.location_id',
      `select coalesce(l.name, 'Unknown') as location, coalesce(sum(s.quantity), 0)::float8 as total_stock
       from stock s join locations l on l.id = s.location_id group by 1`, []],
    ['Dashboard · stock total + low count (2 queries -> 1)',
      `select s.quantity, s.reserved_quantity, p.low_stock_threshold from stock s join products p on p.id = s.product_id where p.is_active = true`,
      `select coalesce(sum(s.quantity), 0)::float8 as total_stock,
              count(*) filter (where ${AVAIL} <= 0 or ${AVAIL} <= ${THR})::int as low_count
       from stock s join products p on p.id = s.product_id where p.is_active = true`, []],
    ['Dashboard · month in/out',
      'select transaction_type, quantity from stock_transactions t where t.created_at >= $1',
      `select coalesce(sum(t.quantity) filter (where t.transaction_type = 'in'), 0)::float8 as stock_in,
              coalesce(sum(t.quantity) filter (where t.transaction_type = 'out'), 0)::float8 as stock_out
       from stock_transactions t where t.created_at >= $1`, [monthStart]],
    ['Reports · stock-movement 30d',
      'select created_at, transaction_type, quantity, from_location_id from stock_transactions where created_at >= $1 order by created_at',
      `select to_char(d.day, 'YYYY-MM-DD') as day, d.transaction_type, d.quantity from (
         select date_trunc('day', (created_at at time zone 'UTC') + make_interval(secs => 330::float8 * 60)) as day, transaction_type,
                coalesce(sum(quantity), 0)::float8 as quantity
         from stock_transactions where created_at >= $1 and not (transaction_type = 'transfer' and from_location_id is null)
         group by 1, 2) d order by 1`, [d30]],
    ['Transactions summary · top products (all time)',
      `select t.product_id, p.name, p.sku, count(*)::int as count, coalesce(sum(${QTY}), 0)::float8 as quantity
       from stock_transactions t join products p on p.id = t.product_id
       group by t.product_id, p.name, p.sku order by quantity desc, p.name asc limit 8`,
      `with agg as (select t.product_id, count(*)::int as count, coalesce(sum(${QTY}), 0)::float8 as quantity
                    from stock_transactions t group by t.product_id)
       select a.product_id, p.name, p.sku, a.count, a.quantity from agg a join products p on p.id = a.product_id
       order by a.quantity desc, p.name asc limit 8`, []],
    ['Transactions summary · by day (all time)',
      `select to_char((t.created_at at time zone 'UTC') + make_interval(mins => 330), 'YYYY-MM-DD') as day,
              t.transaction_type, coalesce(sum(${QTY}), 0)::float8 as quantity
       from stock_transactions t group by 1, 2 order by 1 asc`,
      `select to_char(d.day, 'YYYY-MM-DD') as day, d.transaction_type, d.quantity from (
         select date_trunc('day', (t.created_at at time zone 'UTC') + make_interval(mins => 330)) as day,
                t.transaction_type, coalesce(sum(${QTY}), 0)::float8 as quantity
         from stock_transactions t group by 1, 2) d order by 1 asc`, []],
    ['Current stock · first-page aggregates (3 queries -> 1)',
      `select count(*)::int as count from stock s join products p on p.id = s.product_id join locations l on l.id = s.location_id;
       -- + status counts + per-warehouse sums (measured as one union for comparability)`,
      null, []],
    ['Predictions · base (lookback 90)',
      `with out_tx as (select product_id, from_location_id as location_id, quantity, created_at from stock_transactions
         where transaction_type = 'out' and from_location_id is not null and created_at >= now() - (interval '1 day' * 90::numeric)),
       recent_half as (select product_id, location_id, coalesce(sum(quantity), 0) as qty from out_tx where created_at >= now() - (interval '1 day' * (90::numeric / 2)) group by product_id, location_id),
       older_half as (select product_id, location_id, coalesce(sum(quantity), 0) as qty from out_tx where created_at < now() - (interval '1 day' * (90::numeric / 2)) group by product_id, location_id),
       total_out as (select product_id, location_id, coalesce(sum(quantity), 0) as qty from out_tx group by product_id, location_id)
       select s.product_id, s.location_id, p.name, l.name, coalesce(t.qty, 0), coalesce(r.qty, 0), coalesce(o.qty, 0)
       from stock s join products p on p.id = s.product_id join locations l on l.id = s.location_id
       left join total_out t on t.product_id = s.product_id and t.location_id = s.location_id
       left join recent_half r on r.product_id = s.product_id and r.location_id = s.location_id
       left join older_half o on o.product_id = s.product_id and o.location_id = s.location_id
       where p.is_active = true order by p.name, l.name`,
      `with out_agg as (select product_id, from_location_id as location_id, coalesce(sum(quantity), 0) as total_qty,
          coalesce(sum(quantity) filter (where created_at >= now() - (interval '1 day' * (90::numeric / 2))), 0) as recent_qty,
          coalesce(sum(quantity) filter (where created_at < now() - (interval '1 day' * (90::numeric / 2))), 0) as older_qty
         from stock_transactions where transaction_type = 'out' and from_location_id is not null and created_at >= now() - (interval '1 day' * 90::numeric)
         group by product_id, from_location_id)
       select s.product_id, s.location_id, p.name, l.name, coalesce(a.total_qty, 0), coalesce(a.recent_qty, 0), coalesce(a.older_qty, 0)
       from stock s join products p on p.id = s.product_id join locations l on l.id = s.location_id
       left join out_agg a on a.product_id = s.product_id and a.location_id = s.location_id
       where p.is_active = true order by p.name, l.name`, []],
    ['Expiry alerts · FIFO (page 1)',
      `select b.* from (with receipts as (select t.id, t.product_id, t.to_location_id as loc, t.quantity, t.created_at from stock_transactions t
          where t.transaction_type in ('in', 'transfer') and t.to_location_id is not null and t.quantity > 0
            and t.product_id in (select e.product_id from stock_transactions e where e.transaction_type = 'in' and e.expiry_date is not null and e.expiry_date <= $1)),
        ranked as (select r.id, r.product_id, r.loc, r.quantity, coalesce(sum(r.quantity) over (partition by r.product_id, r.loc order by r.created_at desc, r.id desc rows between unbounded preceding and 1 preceding), 0) as newer_qty from receipts r),
        alloc as (select rk.id, greatest(0, least(rk.quantity, coalesce(s.quantity, 0) - rk.newer_qty)) as remaining_quantity from ranked rk left join stock s on s.product_id = rk.product_id and s.location_id = rk.loc)
        select t.*, a.remaining_quantity, jsonb_build_object('id', p.id, 'name', p.name, 'sku', p.sku, 'image_url', p.image_url) as products,
               case when l.id is null then null else jsonb_build_object('id', l.id, 'name', l.name) end as to_location
        from stock_transactions t join alloc a on a.id = t.id join products p on p.id = t.product_id left join locations l on l.id = t.to_location_id
        where t.transaction_type = 'in' and t.expiry_date is not null and t.expiry_date <= $1 and a.remaining_quantity > 0) b order by b.expiry_date, b.id limit 51`,
      `select b.* from (with receipts as (select t.id, t.product_id, t.to_location_id as loc, t.quantity, t.created_at from stock_transactions t
          where t.transaction_type in ('in', 'transfer') and t.to_location_id is not null and t.quantity > 0
            and t.product_id in (select e.product_id from stock_transactions e where e.transaction_type = 'in' and e.expiry_date is not null and e.expiry_date <= $1)),
        ranked as (select r.id, r.created_at, r.product_id, r.loc, r.quantity, coalesce(sum(r.quantity) over (partition by r.product_id, r.loc order by r.created_at desc, r.id desc rows between unbounded preceding and 1 preceding), 0) as newer_qty from receipts r),
        alloc as (select rk.id, rk.created_at, greatest(0, least(rk.quantity, coalesce(s.quantity, 0) - rk.newer_qty)) as remaining_quantity from ranked rk left join stock s on s.product_id = rk.product_id and s.location_id = rk.loc)
        select t.*, a.remaining_quantity, jsonb_build_object('id', p.id, 'name', p.name, 'sku', p.sku, 'image_url', p.image_url) as products,
               case when l.id is null then null else jsonb_build_object('id', l.id, 'name', l.name) end as to_location
        from alloc a join stock_transactions t on t.id = a.id and t.created_at = a.created_at join products p on p.id = t.product_id left join locations l on l.id = t.to_location_id
        where t.transaction_type = 'in' and t.expiry_date is not null and t.expiry_date <= $1 and a.remaining_quantity > 0) b order by b.expiry_date, b.id limit 51`, [exp]],
    ['Low stock · page 1',
      `select b.* from (select s.*, jsonb_build_object('id', p.id, 'name', p.name, 'sku', p.sku, 'low_stock_threshold', p.low_stock_threshold, 'image_url', p.image_url) as products,
          jsonb_build_object('id', l.id, 'name', l.name) as locations, ${AVAIL} as __sort_avail, p.name as __sort_pname
        from stock s join products p on p.id = s.product_id join locations l on l.id = s.location_id
        where p.is_active = true and ${AVAIL} <= ${THR}) b order by b.__sort_avail, b.__sort_pname, b.id limit 51`,
      `select b.* from (select s.*, (select jsonb_build_object('id', p2.id, 'name', p2.name, 'sku', p2.sku, 'low_stock_threshold', p2.low_stock_threshold, 'image_url', p2.image_url) from products p2 where p2.id = s.product_id) as products,
          (select jsonb_build_object('id', l2.id, 'name', l2.name) from locations l2 where l2.id = s.location_id) as locations, ${AVAIL} as __sort_avail, p.name as __sort_pname
        from stock s join products p on p.id = s.product_id join locations l on l.id = s.location_id
        where p.is_active = true and ${AVAIL} <= ${THR}) b order by b.__sort_avail, b.__sort_pname, b.id limit 51`, []],
    ['Inventory movement summary 30d',
      `with tx as (select product_id, from_location_id, to_location_id, transaction_type, quantity from stock_transactions
          where created_at >= $1 and product_id in (select id from products where is_active = true)),
        mv as (select to_location_id as loc, product_id, 'stock_in' as cat, quantity as qty from tx where transaction_type = 'in' and to_location_id is not null
          union all select from_location_id, product_id, 'stock_out', quantity from tx where transaction_type = 'out' and from_location_id is not null
          union all select from_location_id, product_id, 'transfer_out', quantity from tx where transaction_type = 'transfer' and from_location_id is not null
          union all select to_location_id, product_id, 'transfer_in', quantity from tx where transaction_type = 'transfer' and to_location_id is not null
          union all select coalesce(from_location_id, to_location_id), product_id, 'damaged', quantity from tx where transaction_type = 'damage')
        select loc, product_id, cat, sum(qty)::float8 as qty from mv group by loc, product_id, cat`,
      `select v.loc, t.product_id, v.cat, sum(t.quantity)::float8 as qty from stock_transactions t
        cross join lateral (values ('stock_in', t.transaction_type = 'in' and t.to_location_id is not null, t.to_location_id),
          ('stock_out', t.transaction_type = 'out' and t.from_location_id is not null, t.from_location_id),
          ('transfer_out', t.transaction_type = 'transfer' and t.from_location_id is not null, t.from_location_id),
          ('transfer_in', t.transaction_type = 'transfer' and t.to_location_id is not null, t.to_location_id),
          ('damaged', t.transaction_type = 'damage', coalesce(t.from_location_id, t.to_location_id))) v(cat, ok, loc)
        where t.created_at >= $1 and t.product_id in (select id from products where is_active = true) and v.ok
        group by v.loc, t.product_id, v.cat`, [d30]],
  ];
  // Current stock: old = 3 separate statements, new = 1 grouped statement.
  const from = 'from stock s join products p on p.id = s.product_id join locations l on l.id = s.location_id left join categories c on c.id = p.category_id left join clusters cl on cl.id = l.cluster_id';
  const csOld = [
    `select count(*)::int as count ${from}`,
    `select count(*)::int as total, count(*) filter (where ${AVAIL} <= 0)::int, count(*) filter (where ${AVAIL} > 0 and ${AVAIL} <= ${THR})::int,
            count(*) filter (where ${AVAIL} > ${THR})::int, coalesce(sum(s.quantity), 0) ${from}`,
    `select l.id, l.name, coalesce(sum(s.quantity), 0) as quantity ${from} group by l.id, l.name order by 3 desc`,
  ];
  const csNew = `select l.id as location_id, l.name as location_name, coalesce(sum(s.quantity), 0) as quantity, count(*)::int as n,
      count(*) filter (where ${AVAIL} <= 0)::int as n_out, count(*) filter (where ${AVAIL} > 0 and ${AVAIL} <= ${THR})::int as n_low,
      count(*) filter (where ${AVAIL} > ${THR})::int as n_in, coalesce(sum(sum(s.quantity)) over (), 0) as total_quantity
    ${from} group by l.id, l.name order by 3 desc`;

  const out = [];
  for (const [name, before, after, params] of cases) {
    let b; let a;
    if (before && after) {
      b = await measure(c, before, params);
      a = await measure(c, after, params);
    } else {
      const parts = [];
      for (const s of csOld) parts.push(await measure(c, s, []));
      b = parts.reduce((x, y) => ({ exec: x.exec + y.exec, plan: x.plan + y.plan, hit: x.hit + y.hit, read: x.read + y.read, temp: x.temp + y.temp, rows: y.rows, json: y.json }));
      a = await measure(c, csNew, []);
    }
    out.push({ name, before: b, after: a });
    if (PLANS) {
      fs.mkdirSync(PLANS, { recursive: true });
      const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      fs.writeFileSync(path.join(PLANS, `${slug}.before.json`), JSON.stringify(b.json, null, 1));
      fs.writeFileSync(path.join(PLANS, `${slug}.after.json`), JSON.stringify(a.json, null, 1));
    }
  }
  await c.query('rollback');
  await c.end();
  const f = (x) => x.toFixed(1);
  console.log('| Query | Exec before → after (ms) | Planning (ms) | Rows returned to API | Buffer hits | Buffer reads (disk) | Temp blocks |');
  console.log('|---|---|---|---|---|---|---|');
  for (const r of out) {
    console.log(`| ${r.name} | ${f(r.before.exec)} → **${f(r.after.exec)}** | ${f(r.before.plan)} → ${f(r.after.plan)} | ${r.before.rows} → ${r.after.rows} | ${r.before.hit} → ${r.after.hit} | ${r.before.read} → ${r.after.read} | ${r.before.temp} → ${r.after.temp} |`);
  }
})().catch((e) => { console.error(e); process.exit(1); });
