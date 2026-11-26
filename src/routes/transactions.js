'use strict';
const router = require('express').Router();
const { withTenant } = require('../utils/db');
const authenticate = require('../middleware/auth');
const checkSubscription = require('../middleware/checkSubscription');
const { ok, fail, PAGE_SIZES } = require('../utils/response');
const { keysetPage, sendKeyset } = require('../utils/keyset');
const { scopeLocationId } = require('../utils/reportScope');
const { resolveDateBounds, parseTzOffset } = require('../utils/dateRange');

const cache = require('../utils/cache');
const { cachedValue } = require('../middleware/cache');

router.use(authenticate, checkSubscription);

const SELECT_JOINED = `
  select t.*,
    jsonb_build_object('id', p.id, 'name', p.name, 'sku', p.sku, 'unit', p.unit, 'image_url', p.image_url) as products,
    case when fl.id is null then null else jsonb_build_object('id', fl.id, 'name', fl.name) end as from_location,
    case when tl.id is null then null else jsonb_build_object('id', tl.id, 'name', tl.name) end as to_location,
    case when fr.id is null then null else jsonb_build_object('id', fr.id, 'code', fr.code, 'name', fr.name) end as from_rack,
    case when tr.id is null then null else jsonb_build_object('id', tr.id, 'code', tr.code, 'name', tr.name) end as to_rack,
    case when u.id is null then null else jsonb_build_object('id', u.id, 'full_name', u.full_name, 'avatar_url', u.avatar_url, 'created_at', u.created_at) end as performed_by_profile
  from stock_transactions t
  join products p on p.id = t.product_id
  left join locations fl on fl.id = t.from_location_id
  left join locations tl on tl.id = t.to_location_id
  left join racks fr on fr.id = t.from_rack_id
  left join racks tr on tr.id = t.to_rack_id
  left join admin_users u on u.id = t.performed_by
`;

// Shared by GET / and reports.js's /export/csv so exports always match the
// filtered list. `type` accepts either one value or a comma-separated list
// (e.g. "damage,damage_restore,damage_writeoff" for the Damaged Products
// report) — existing single-type callers are unaffected.
function buildTransactionFilters(query, alias = 't', scopeLoc = null) {
  const { product_id, category_id, type, location_id, rack_id, performed_by, from_date, to_date, tz } = query;
  const conditions = [];
  const params = [];
  if (product_id) { params.push(product_id); conditions.push(`${alias}.product_id = $${params.length}`); }
  if (category_id) {
    params.push(category_id);
    conditions.push(`exists (select 1 from products p2 where p2.id = ${alias}.product_id and p2.category_id = $${params.length})`);
  }
  if (type) {
    const types = String(type).split(',').map((s) => s.trim()).filter(Boolean);
    params.push(types);
    conditions.push(`${alias}.transaction_type = any($${params.length})`);
  }
  if (location_id) { params.push(location_id); conditions.push(`(${alias}.from_location_id = $${params.length} or ${alias}.to_location_id = $${params.length})`); }
  if (rack_id) { params.push(rack_id); conditions.push(`(${alias}.from_rack_id = $${params.length} or ${alias}.to_rack_id = $${params.length})`); }
  if (performed_by) { params.push(performed_by); conditions.push(`${alias}.performed_by = $${params.length}`); }
  // from_date/to_date are calendar days in the caller's timezone (`tz` = minutes
  // east of UTC, e.g. IST = 330); the whole to_date day is included. Without tz
  // they're UTC days, as before. See utils/dateRange.js.
  const { fromIso, toExclusiveIso } = resolveDateBounds({ from_date, to_date, tz });
  if (fromIso) { params.push(fromIso); conditions.push(`${alias}.created_at >= $${params.length}`); }
  if (toExclusiveIso) { params.push(toExclusiveIso); conditions.push(`${alias}.created_at < $${params.length}`); }
  // A manager/staff member is confined to their own warehouse regardless of
  // what location_id (if any) they passed above — this is ANDed on, so it
  // can only narrow the result, never widen it.
  if (scopeLoc) { params.push(scopeLoc); conditions.push(`(${alias}.from_location_id = $${params.length} or ${alias}.to_location_id = $${params.length})`); }
  return { where: conditions.length ? `where ${conditions.join(' and ')}` : '', params };
}

// GET /transactions — paginated, filterable (from_date/to_date honour `tz`).
// ?cursor=<pagination.next_cursor> (keyset, newest first by (created_at, id))
// or legacy ?page= — see utils/keyset.js.
router.get('/', async (req, res) => {
  try {
    const scopeLoc = scopeLocationId(req);
    const page = await withTenant(req.user.tenant_schema, async (client) => {
      const { where, params } = buildTransactionFilters(req.query, 't', scopeLoc);
      return keysetPage(client, {
        baseSql: `${SELECT_JOINED} ${where}`,
        params,
        countSql: `select count(*)::int as count from stock_transactions t ${where}`,
        keys: [{ col: 'created_at', dir: 'desc', type: 'timestamptz' }, { col: 'id', dir: 'desc', type: 'uuid' }],
        sortId: 'transactions',
        query: req.query,
        sizes: PAGE_SIZES.transactions,
      });
    });
    return sendKeyset(res, page);
  } catch (err) {
    return fail(res, err.message, err.status || 400);
  }
});

const TRANSACTION_TYPES = ['in', 'out', 'transfer', 'adjustment', 'damage', 'damage_restore', 'damage_writeoff'];

// GET /transactions/summary — same filters (and manager/staff warehouse scope)
// as GET /transactions, but aggregated in SQL over the FULL filtered set rather
// than one page, so report totals are never truncated by pagination.
// Response: { total_count, total_quantity, total_in, total_out,
//             by_type: { <type>: { count, quantity } } (every type zero-filled),
//             current_damaged_quantity,
//             by_product: [{ product_id, name, sku, count, quantity }]  (top N by
//               quantity, N = ?top_n, default 8, max 50),
//             by_day: [{ day: 'YYYY-MM-DD', <type>: quantity... }]  (local
//               calendar days in `tz`, ascending, only days with activity) }
// current_damaged_quantity is the live sum of stock.damaged_quantity (not a
// historical figure), narrowed by the same location/product/category filters
// and warehouse scope.
router.get('/summary', async (req, res) => {
  try {
    const scopeLoc = scopeLocationId(req);
    // Redis cache-aside (utils/cache.js): per tenant + warehouse scope + every
    // query parameter; invalidated by any stock/product/transfer/request write.
    const summary = await cachedValue(req, res, { group: 'inventory', resource: 'transactions.summary', scope: scopeLoc || 'all', params: req.query, ttl: cache.TTL.report }, () => withTenant(req.user.tenant_schema, async (client) => {
      const { where, params } = buildTransactionFilters(req.query, 't', scopeLoc);
      // Transfer quantity rule (same as /reports/stock-movement and
      // /reports/inventory-movement/summary): organisation-wide a transfer
      // counts once — its source side. A direct /stock/transfer writes two legs
      // (source-only + destination-only rows), a workflow transfer one row with
      // both; so the destination-only leg contributes 0 quantity unless the
      // query is narrowed to a warehouse/rack (then each matching leg counts).
      // `count` stays a plain row count (it's what the list shows).
      const orgWide = !scopeLoc && !req.query.location_id && !req.query.rack_id;
      const QTY = `case when ${orgWide ? 'true' : 'false'} and t.transaction_type = 'transfer' and t.from_location_id is null then 0 else t.quantity end`;
      const { rows: typeRows } = await client.query(
        `select t.transaction_type, count(*)::int as count, coalesce(sum(${QTY}), 0)::float8 as quantity
         from stock_transactions t ${where}
         group by t.transaction_type`,
        params
      );

      const { location_id, product_id, category_id } = req.query;
      const dConds = [];
      const dParams = [];
      if (scopeLoc) { dParams.push(scopeLoc); dConds.push(`s.location_id = $${dParams.length}`); }
      if (location_id) { dParams.push(location_id); dConds.push(`s.location_id = $${dParams.length}`); }
      if (product_id) { dParams.push(product_id); dConds.push(`s.product_id = $${dParams.length}`); }
      if (category_id) {
        dParams.push(category_id);
        dConds.push(`exists (select 1 from products p2 where p2.id = s.product_id and p2.category_id = $${dParams.length})`);
      }
      const { rows: dmgRows } = await client.query(
        `select coalesce(sum(s.damaged_quantity), 0)::float8 as damaged from stock s
         ${dConds.length ? `where ${dConds.join(' and ')}` : ''}`,
        dParams
      );

      // Top-N products by quantity over the full filtered set.
      let topN = parseInt(req.query.top_n, 10);
      if (!Number.isFinite(topN) || topN < 1) topN = 8;
      if (topN > 50) topN = 50;
      const prodParams = [...params, topN];
      // Aggregate by product_id first, join products only for the grouped rows
      // (OPTIMIZATION.txt): same result as grouping by (product_id, name, sku)
      // after the 1:1 join, without carrying name/sku through every row.
      const { rows: prodRows } = await client.query(
        `with agg as (
           select t.product_id, count(*)::int as count, coalesce(sum(${QTY}), 0)::float8 as quantity
           from stock_transactions t
           ${where}
           group by t.product_id
         )
         select a.product_id, p.name, p.sku, a.count, a.quantity
         from agg a join products p on p.id = a.product_id
         order by a.quantity desc, p.name asc
         limit $${prodParams.length}`,
        prodParams
      );

      // Per local day (caller's tz) per type. created_at is timestamptz, so
      // shift the UTC wall-clock by the offset before truncating to a date.
      const tzMinutes = parseTzOffset(req.query.tz);
      const dayParams = [...params, tzMinutes];
      const { rows: dayRows } = await client.query(
        // Truncate per row, format per GROUP (to_char once per day, not per row).
        `select to_char(d.day, 'YYYY-MM-DD') as day, d.transaction_type, d.quantity
         from (
           select date_trunc('day', (t.created_at at time zone 'UTC') + make_interval(mins => $${dayParams.length}::int)) as day,
                  t.transaction_type, coalesce(sum(${QTY}), 0)::float8 as quantity
           from stock_transactions t ${where}
           group by 1, 2
         ) d
         order by 1 asc`,
        dayParams
      );
      const dayMap = new Map();
      for (const r of dayRows) {
        if (!dayMap.has(r.day)) {
          const blank = { day: r.day };
          for (const t of TRANSACTION_TYPES) blank[t] = 0;
          dayMap.set(r.day, blank);
        }
        dayMap.get(r.day)[r.transaction_type] = r.quantity;
      }

      const byType = {};
      for (const t of TRANSACTION_TYPES) byType[t] = { count: 0, quantity: 0 };
      let totalCount = 0;
      let totalQuantity = 0;
      for (const r of typeRows) {
        byType[r.transaction_type] = { count: r.count, quantity: r.quantity };
        totalCount += r.count;
        totalQuantity += r.quantity;
      }
      return {
        total_count: totalCount,
        total_quantity: totalQuantity,
        total_in: byType.in.quantity,
        total_out: byType.out.quantity,
        by_type: byType,
        current_damaged_quantity: dmgRows[0].damaged,
        by_product: prodRows.map((r) => ({
          product_id: r.product_id, name: r.name, sku: r.sku, count: r.count, quantity: r.quantity,
        })),
        by_day: [...dayMap.values()],
      };
    }));
    return ok(res, summary);
  } catch (err) {
    return fail(res, err.message, err.status || 400);
  }
});

// GET /transactions/:id
router.get('/:id', async (req, res) => {
  try {
    const scopeLoc = scopeLocationId(req);
    const tx = await withTenant(req.user.tenant_schema, async (client) => {
      const { rows } = await client.query(`${SELECT_JOINED} where t.id = $1`, [req.params.id]);
      return rows[0] || null;
    });
    if (!tx) return fail(res, 'Transaction not found', 404);
    if (scopeLoc && tx.from_location_id !== scopeLoc && tx.to_location_id !== scopeLoc) {
      return fail(res, 'You do not have access to this warehouse', 403);
    }
    return ok(res, tx);
  } catch (err) {
    return fail(res, err.message, err.status || 404);
  }
});

module.exports = router;
module.exports.buildTransactionFilters = buildTransactionFilters;
