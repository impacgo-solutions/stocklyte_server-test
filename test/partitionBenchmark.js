'use strict';
/**
 * Partitioning benchmark: plain stock_transactions vs RANGE-partitioned
 * (monthly on created_at), same rows, same secondary indexes.
 *
 * LOCAL / throwaway databases only. Build the two schemas first with
 * docs/partitioning/part_build.sql, then:
 *
 *   PART_BENCH_DATABASE_URL=postgres://postgres@localhost:55432/stocklyte_pagtest \
 *   node test/partitionBenchmark.js bench_plain_m bench_part_m
 *
 * Every query is a real StockLyte query shape (src/routes/*, src/exports/*).
 * Each runs 1 warm-up + 5 timed EXPLAIN (ANALYZE, BUFFERS) runs; the median is
 * reported with buffers, rows and partitions actually scanned. Write and
 * maintenance tests run inside transactions that are ROLLED BACK.
 */
const { Client } = require('pg');

const url = process.env.PART_BENCH_DATABASE_URL;
const [plain, part] = process.argv.slice(2);
if (!url || !plain || !part) {
  console.error('usage: PART_BENCH_DATABASE_URL=... node test/partitionBenchmark.js <plain_schema> <part_schema>');
  process.exit(1);
}
if (/stocklyte_(production|test)\b/.test(url)) {
  console.error('Refusing to run against TEST/production — local throwaway databases only.');
  process.exit(1);
}

const RUNS = Number(process.env.PART_BENCH_RUNS || 5);

function walk(node, acc) {
  if (node['Relation Name']) acc.rels.add(node['Relation Name']);
  if (node['Subplans Removed']) acc.removed += node['Subplans Removed'];
  for (const c of node.Plans || []) walk(c, acc);
  return acc;
}

async function explain(c, sql, params) {
  const { rows } = await c.query(`explain (analyze, buffers, format json) ${sql}`, params);
  const plan = rows[0]['QUERY PLAN'][0];
  const acc = walk(plan.Plan, { rels: new Set(), removed: 0 });
  const parts = [...acc.rels].filter((r) => /^stock_transactions_(\d{4}(_\d{2}|q\d)?|default)$/.test(r)).length;
  return {
    ms: plan['Execution Time'] + plan['Planning Time'],
    exec: plan['Execution Time'],
    plan: plan['Planning Time'],
    buffers: (plan.Plan['Shared Hit Blocks'] || 0) + (plan.Plan['Shared Read Blocks'] || 0),
    rows: plan.Plan['Actual Rows'],
    partitions: parts,
  };
}

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };

async function measure(c, schema, sql, params) {
  await c.query(`set search_path = "${schema}"`);
  await explain(c, sql, params); // warm-up
  const runs = [];
  for (let i = 0; i < RUNS; i++) runs.push(await explain(c, sql, params));
  const m = median(runs.map((r) => r.ms));
  const pick = runs.find((r) => r.ms === m);
  return { ...pick, ms: m };
}

async function timed(c, fn) {
  const t = process.hrtime.bigint();
  await fn();
  return Number(process.hrtime.bigint() - t) / 1e6;
}

(async () => {
  const c = new Client({ connectionString: url });
  await c.connect();
  await c.query("set jit = off"); // stable timings for short queries
  // Single-process plans: on Windows, starting parallel workers costs ~100-200 ms
  // (process spawn) and would dominate; production is Linux. Same for both schemas.
  await c.query("set max_parallel_workers_per_gather = 0");
  const one = async (sql, p) => (await c.query(sql, p)).rows[0];

  // Fixtures picked from the data (same values used for both schemas).
  await c.query(`set search_path = "${plain}"`);
  const total = (await one('select count(*)::int n, min(created_at) lo, max(created_at) hi from stock_transactions'));
  const mid = await one(`select id, created_at from stock_transactions order by created_at offset ${Math.floor(total.n / 2)} limit 1`);
  const loc = (await one('select id from locations order by name limit 1')).id;
  const prod = (await one(`select product_id id from stock_transactions group by 1 order by count(*) desc limit 1`)).id;
  const prods = (await c.query('select id from products order by sku limit 10')).rows.map((r) => r.id);
  const now = new Date(total.hi);
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const lastMonthFrom = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString();
  const ago = (days) => new Date(now.getTime() - days * 86400000).toISOString();

  const JOINED = `select t.*, p.name product_name, p.sku product_sku, fl.name from_name, tl.name to_name
    from stock_transactions t join products p on p.id = t.product_id
    left join locations fl on fl.id = t.from_location_id left join locations tl on tl.id = t.to_location_id`;

  const cases = [
    ['1. Single record by id (GET /transactions/:id)', `${JOINED} where t.id = $1`, [mid.id]],
    ['2. Warehouse history, first page (GET /transactions?location_id)',
      `${JOINED} where (t.from_location_id = $1 or t.to_location_id = $1) order by t.created_at desc, t.id desc limit 51`, [loc]],
    ['3. Product history, first page (GET /transactions?product_id)',
      `${JOINED} where t.product_id = $1 order by t.created_at desc, t.id desc limit 51`, [prod]],
    ['4. Monthly report: current month by type (GET /reports/summary)',
      `select transaction_type, sum(quantity) from stock_transactions t where t.created_at >= $1 group by 1`, [monthStart]],
    ['5. Date-range report, 1 month raw rows (GET /reports/stock-movement)',
      `select created_at, transaction_type, quantity, from_location_id from stock_transactions where created_at >= $1 and created_at < $2 order by created_at`,
      [lastMonthFrom, monthStart]],
    ['6. Date-range summary, 90 days top products (GET /transactions/summary)',
      `select t.product_id, p.name, sum(t.quantity) q from stock_transactions t join products p on p.id = t.product_id
       where t.created_at >= $1 group by 1, 2 order by q desc limit 8`, [ago(90)]],
    ['7. Historical: 1 month, 2 years ago, warehouse filter',
      `${JOINED} where t.created_at >= $1 and t.created_at < $2 and (t.from_location_id = $3 or t.to_location_id = $3) order by t.created_at desc, t.id desc limit 51`,
      [ago(760), ago(730), loc]],
    ['8. Large export: 1 year ordered (exports / CSV)',
      `${JOINED} where t.created_at >= $1 order by t.created_at desc, t.id desc`, [ago(365)]],
    ['9. Cursor page in the middle of history (keyset seek)',
      `${JOINED} where t.created_at <= $1 and (t.created_at, t.id) < ($1::timestamptz, $2::uuid) order by t.created_at desc, t.id desc limit 51`,
      [mid.created_at, mid.id]],
    ['10. Multiple filters: out + warehouse + 30 days',
      `${JOINED} where t.created_at >= $1 and t.transaction_type = any($2) and (t.from_location_id = $3 or t.to_location_id = $3) order by t.created_at desc, t.id desc limit 51`,
      [ago(30), ['in', 'out'], loc]],
    ['11. Spanning partitions: 6-month count by warehouse',
      `select count(*) from stock_transactions t where t.created_at >= $1 and (t.from_location_id = $2 or t.to_location_id = $2)`, [ago(182), loc]],
    ['12a. No date filter: unfiltered count (first-page total)', 'select count(*)::int from stock_transactions t', []],
    ['12b. No date filter: recent 10 for a warehouse (dashboard)',
      `${JOINED} where t.from_location_id = $1 or t.to_location_id = $1 order by t.created_at desc limit 10`, [loc]],
    ['12c. No lower bound: inventory-movement ledger replay (10 products)',
      `select product_id, from_location_id, to_location_id, transaction_type, quantity, created_at from stock_transactions
       where product_id = any($1) and created_at <= $2 order by created_at asc`, [prods, total.hi]],
    ['13. Predictions: 90-day outbound per product+warehouse',
      `select product_id, from_location_id, sum(quantity) from stock_transactions
       where transaction_type = 'out' and from_location_id is not null and created_at >= now() - interval '90 days' group by 1, 2`, []],
  ];

  const out = [];
  for (const [name, sql, params] of cases) {
    const a = await measure(c, plain, sql, params);
    const b = await measure(c, part, sql, params);
    out.push({ name, a, b });
    console.log(`${name}\n   plain: ${a.ms.toFixed(2)} ms  buf=${a.buffers} rows=${a.rows}\n   part : ${b.ms.toFixed(2)} ms  buf=${b.buffers} rows=${b.rows} partitions=${b.partitions} (plan ${b.plan.toFixed(2)} ms)`);
  }

  // ── Writes: 2,000 single-row inserts (like the app), rolled back. Warm-up
  // round first, then 3 alternating rounds; the best round is reported.
  const writes = { [plain]: Infinity, [part]: Infinity };
  for (let round = 0; round < 4; round++) {
    for (const s of round % 2 ? [part, plain] : [plain, part]) {
      await c.query(`set search_path = "${s}"`);
      await c.query('begin');
      const ms = await timed(c, async () => {
        for (let i = 0; i < 2000; i++) {
          await c.query(`insert into stock_transactions (product_id, transaction_type, quantity, to_location_id) values ($1, 'in', 1, $2)`, [prod, loc]);
        }
      });
      await c.query('rollback');
      if (round > 0) writes[s] = Math.min(writes[s], ms);
    }
  }

  // ── Maintenance: remove the oldest month (delete vs detach), rolled back ──
  const oldest = await one(`select date_trunc('month', min(created_at) at time zone 'UTC') at time zone 'UTC' lo from "${plain}".stock_transactions`);
  const oldestEnd = new Date(new Date(oldest.lo).getTime()); oldestEnd.setUTCMonth(oldestEnd.getUTCMonth() + 1);
  // Real names from the catalog (works for month / quarter / year layouts).
  const kids = (await c.query(`select c.relname from pg_inherits i join pg_class c on c.oid = i.inhrelid
     where i.inhparent = to_regclass($1) and c.relname <> 'stock_transactions_default' order by 1`, [`"${part}".stock_transactions`])).rows.map((r) => r.relname);
  const partName = kids[0];
  let del;
  await c.query('begin');
  const delTime = await timed(c, async () => {
    del = await c.query(`delete from "${plain}".stock_transactions where created_at >= $1 and created_at < $2`, [oldest.lo, oldestEnd]);
  });
  await c.query('rollback');
  await c.query('begin');
  const detachTime = await timed(c, () => c.query(`alter table "${part}".stock_transactions detach partition "${part}"."${partName}"`));
  await c.query('rollback');

  // ── Sizes ─────────────────────────────────────────────────────────────────
  const size = async (s) => one(`select
      pg_size_pretty(sum(pg_relation_size(c.oid)) filter (where c.relkind = 'r')) heap,
      pg_size_pretty(sum(pg_relation_size(c.oid)) filter (where c.relkind = 'i')) idx,
      sum(pg_relation_size(c.oid))::bigint total_b,
      count(*) filter (where c.relkind = 'r')::int tables, count(*) filter (where c.relkind = 'i')::int indexes
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = $1 and (c.relname like 'stock_transactions%')`, [s]);
  const sa = await size(plain);
  const sb = await size(part);

  // ── VACUUM of the "current" data: whole table vs current month partition ─
  const curPart = (await one(`select tableoid::regclass::text t from "${part}".stock_transactions order by created_at desc limit 1`)).t.split('.').pop().replace(/"/g, '');
  const vacA = await timed(c, () => c.query(`vacuum analyze "${plain}".stock_transactions`));
  const vacB = await timed(c, () => c.query(`vacuum analyze "${part}"."${curPart}"`));

  console.log('\nSUMMARY ' + JSON.stringify({
    rows: total.n, from: total.lo, to: total.hi,
    insert_2000_ms: { plain: Math.round(writes[plain]), part: Math.round(writes[part]) },
    remove_oldest_month: { rows: del.rowCount, delete_ms: Math.round(delTime), detach_ms: Math.round(detachTime) },
    vacuum_ms: { plain_whole_table: Math.round(vacA), part_current_month: Math.round(vacB) },
    size: { plain: sa, part: sb },
  }));
  console.log('TABLE ' + JSON.stringify(out.map((o) => ({
    q: o.name, plain_ms: +o.a.ms.toFixed(2), part_ms: +o.b.ms.toFixed(2), plain_buf: o.a.buffers, part_buf: o.b.buffers,
    rows: o.a.rows, partitions: o.b.partitions,
  }))));
  await c.end();
})().catch((e) => { console.error(e); process.exit(1); });
