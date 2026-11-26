'use strict';
const router = require('express').Router();
const { stringify } = require('csv-stringify/sync');
const { withTenant, inOrder } = require('../utils/db');
const authenticate = require('../middleware/auth');
const checkSubscription = require('../middleware/checkSubscription');
const { ok, fail, PAGE_SIZES, wantsPagination, likePattern } = require('../utils/response');
const { keysetPage, sendKeyset } = require('../utils/keyset');
const { buildTransactionFilters } = require('./transactions');
const { scopeLocationId } = require('../utils/reportScope');
const { stockLevel, AVAILABLE_SQL, THRESHOLD_SQL } = require('../utils/stockLevel');
const { resolveDateBounds } = require('../utils/dateRange');

const cache = require('../utils/cache');
const { cachedValue } = require('../middleware/cache');

router.use(authenticate, checkSubscription);

// Converts a UTC ISO string to a local YYYY-MM-DD date string using the
// client's timezone offset (in minutes east of UTC, e.g. IST = 330).
function toLocalDate(isoStr, tzOffsetMinutes) {
  const offset = Number(tzOffsetMinutes) || 0;
  const ms = new Date(isoStr).getTime() + offset * 60000;
  return new Date(ms).toISOString().slice(0, 10);
}

// GET /reports/summary
// A manager/staff member gets the exact same shape, computed only from
// their own assigned warehouse rather than the whole tenant.
router.get('/summary', async (req, res) => {
  const now = new Date();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();

  try {
    const scopeLoc = scopeLocationId(req);
    // Redis cache-aside (utils/cache.js): per tenant + warehouse scope + every
    // query parameter; invalidated by any stock/product/transfer/request write.
    const summary = await cachedValue(req, res, { group: 'inventory', resource: 'reports.summary', scope: scopeLoc || 'all', params: req.query, ttl: cache.TTL.dashboard, lock: true }, () => withTenant(req.user.tenant_schema, async (client) => {
      const txLocWhere = scopeLoc ? 'and (t.from_location_id = $2 or t.to_location_id = $2)' : '';
      const txLocParams = scopeLoc ? [monthStart, scopeLoc] : [monthStart];

      const [
        { rows: totalProductsRows },
        { rows: stockRows },
        { rows: locationRows },
        { rows: recentTx },
        { rows: monthlyMovements },
      ] = await inOrder(
        () => (scopeLoc
          ? client.query(`select count(distinct p.id)::int as count from products p join stock s on s.product_id = p.id where p.is_active = true and s.location_id = $1`, [scopeLoc])
          : client.query(`select count(*)::int as count from products where is_active = true`)),
        // Archived products are excluded everywhere here, matching total_products.
        // One pass over stock for both the total and the low/out count (same
        // AVAILABLE / threshold rule as utils/stockLevel.js), aggregated in SQL.
        () => client.query(`select coalesce(sum(s.quantity), 0)::float8 as total_stock,
                             count(*) filter (where ${AVAILABLE_SQL} <= 0 or ${AVAILABLE_SQL} <= ${THRESHOLD_SQL})::int as low_count
                      from stock s join products p on p.id = s.product_id
                      where p.is_active = true ${scopeLoc ? 'and s.location_id = $1' : ''}`, scopeLoc ? [scopeLoc] : []),
        () => (scopeLoc
          ? client.query(`select count(*)::int as count from locations where is_active = true and id = $1`, [scopeLoc])
          : client.query(`select count(*)::int as count from locations where is_active = true`)),
        () => client.query(`
          select t.*,
            jsonb_build_object('name', p.name, 'sku', p.sku) as products,
            case when fl.id is null then null else jsonb_build_object('name', fl.name) end as from_location,
            case when tl.id is null then null else jsonb_build_object('name', tl.name) end as to_location
          from stock_transactions t
          join products p on p.id = t.product_id
          left join locations fl on fl.id = t.from_location_id
          left join locations tl on tl.id = t.to_location_id
          ${scopeLoc ? 'where t.from_location_id = $1 or t.to_location_id = $1' : ''}
          order by t.created_at desc, t.id desc limit 10
        `, scopeLoc ? [scopeLoc] : []),
        () => client.query(`select coalesce(sum(t.quantity) filter (where t.transaction_type = 'in'), 0)::float8 as stock_in,
                             coalesce(sum(t.quantity) filter (where t.transaction_type = 'out'), 0)::float8 as stock_out
                      from stock_transactions t where t.created_at >= $1 ${txLocWhere}`, txLocParams),
      );

      const totalStock = stockRows[0].total_stock;
      // (product, warehouse) rows that are low or out — same per-warehouse
      // AVAILABLE rule as the low-stock alerts (utils/stockLevel.js), in SQL.
      const lowStockCount = stockRows[0].low_count;
      const stockInMonth = monthlyMovements[0].stock_in;
      const stockOutMonth = monthlyMovements[0].stock_out;

      return {
        total_products: totalProductsRows[0].count,
        total_stock: totalStock,
        low_stock_count: lowStockCount,
        location_count: locationRows[0].count,
        stock_in_month: stockInMonth,
        stock_out_month: stockOutMonth,
        recent_transactions: recentTx,
      };
    }));
    return ok(res, summary);
  } catch (err) {
    return fail(res, err.message, err.status || 400);
  }
});

// GET /reports/stock-movement?from=&to=&tz=330
router.get('/stock-movement', async (req, res) => {
  const { from_date, to_date, tz } = req.query;
  try {
    const scopeLoc = scopeLocationId(req);
    // Redis cache-aside (utils/cache.js): per tenant + warehouse scope + every
    // query parameter; invalidated by any stock/product/transfer/request write.
    const grouped = await cachedValue(req, res, { group: 'inventory', resource: 'reports.stock_movement', scope: scopeLoc || 'all', params: req.query, ttl: cache.TTL.report }, () => withTenant(req.user.tenant_schema, async (client) => {
      const conditions = [];
      const params = [];
      // from_date/to_date are calendar days in the user's timezone (tz); the whole
      // to_date day is included. Same bounds the buckets below are keyed by.
      const { fromIso, toExclusiveIso } = resolveDateBounds({ from_date, to_date, tz });
      if (fromIso) { params.push(fromIso); conditions.push(`created_at >= $${params.length}`); }
      if (toExclusiveIso) { params.push(toExclusiveIso); conditions.push(`created_at < $${params.length}`); }
      if (scopeLoc) { params.push(scopeLoc); conditions.push(`(from_location_id = $${params.length} or to_location_id = $${params.length})`); }
      const where = conditions.length ? `where ${conditions.join(' and ')}` : '';
      // Grouped by local day + type in SQL (OPTIMIZATION.txt) instead of
      // shipping every transaction row to Node. Same local-day rule as
      // toLocalDate (UTC instant + tz minutes) and the same transfer rule
      // (explained below) applied as a filter.
      params.push(Number(tz) || 0);
      const tzParam = `$${params.length}`;
      const transferRule = scopeLoc ? '' : `${where ? 'and' : 'where'} not (transaction_type = 'transfer' and from_location_id is null)`;
      const { rows: data } = await client.query(
        `select to_char(d.day, 'YYYY-MM-DD') as day, d.transaction_type, d.quantity
         from (
           select date_trunc('day', (created_at at time zone 'UTC') + make_interval(secs => ${tzParam}::float8 * 60)) as day,
                  transaction_type, coalesce(sum(quantity), 0)::float8 as quantity
           from stock_transactions ${where} ${transferRule}
           group by 1, 2
         ) d
         order by 1`,
        params
      );

      // Every transaction type gets a zero-initialised bucket — damage /
      // damage_restore / damage_writeoff previously hit `undefined += n` => NaN
      // (serialised as null). Unknown future types also fall back to 0.
      const grouped = {};
      data.forEach((tx) => {
        // Transfer counting rule (shared with /reports/inventory-movement/summary
        // and /transactions/summary): a direct /stock/transfer is stored as two
        // legs (source row with only from_location_id, destination row with
        // only to_location_id) while an approved workflow transfer is one row
        // with both. Organisation-wide, a transfer counts ONCE — its source
        // side (from_location_id set). When scoped to one warehouse, only the
        // legs touching that warehouse are selected, so each counts.
        // (transfer rule applied in SQL above)
        const day = tx.day;
        if (!grouped[day]) {
          grouped[day] = { date: day, in: 0, out: 0, transfer: 0, adjustment: 0, damage: 0, damage_restore: 0, damage_writeoff: 0 };
        }
        const type = tx.transaction_type;
        grouped[day][type] = (grouped[day][type] || 0) + parseFloat(tx.quantity || 0);
      });
      return Object.values(grouped);
    }));
    return ok(res, grouped);
  } catch (err) {
    return fail(res, err.message, err.status || 400);
  }
});

// GET /reports/by-location
router.get('/by-location', async (req, res) => {
  try {
    const scopeLoc = scopeLocationId(req);
    // Redis cache-aside (utils/cache.js): per tenant + warehouse scope + every
    // query parameter; invalidated by any stock/product/transfer/request write.
    const result = await cachedValue(req, res, { group: 'inventory', resource: 'reports.by_location', scope: scopeLoc || 'all', params: req.query, ttl: cache.TTL.report }, () => withTenant(req.user.tenant_schema, async (client) => {
      // Aggregated in SQL (OPTIMIZATION.txt): one row per warehouse name instead
      // of every stock row; grouping by name exactly as before.
      const { rows } = await client.query(`
        select coalesce(l.name, 'Unknown') as location, coalesce(sum(s.quantity), 0)::float8 as total_stock
        from stock s join locations l on l.id = s.location_id
        ${scopeLoc ? 'where s.location_id = $1' : ''}
        group by 1
      `, scopeLoc ? [scopeLoc] : []);
      return rows;
    }));
    return ok(res, result);
  } catch (err) {
    return fail(res, err.message, err.status || 400);
  }
});

// GET /reports/by-category
// For a manager/staff member, both the stock sum and the product_count are
// scoped to products actually stocked at their own warehouse.
router.get('/by-category', async (req, res) => {
  try {
    const scopeLoc = scopeLocationId(req);
    // Redis cache-aside (utils/cache.js): per tenant + warehouse scope + every
    // query parameter; invalidated by any stock/product/transfer/request write.
    const result = await cachedValue(req, res, { group: 'inventory', resource: 'reports.by_category', scope: scopeLoc || 'all', params: req.query, ttl: cache.TTL.report }, () => withTenant(req.user.tenant_schema, async (client) => {
      // One grouped pass (OPTIMIZATION.txt): stock is summed per product once,
      // instead of a correlated sum(stock) subquery executed for every product.
      // Same rules: active products, grouped by category NAME, 'Uncategorized'
      // for none; scoped users only see products stocked at their warehouse.
      const { rows } = await client.query(`
        with ps as (
          select s.product_id, sum(s.quantity) as q
          from stock s ${scopeLoc ? 'where s.location_id = $1' : ''}
          group by s.product_id
        )
        select coalesce(c.name, 'Uncategorized') as category,
               coalesce(min(c.color), '#14B8A6') as color,
               coalesce(sum(ps.q), 0)::float8 as total_stock,
               count(*)::int as product_count
        from products p
        left join categories c on c.id = p.category_id
        ${scopeLoc ? 'join' : 'left join'} ps on ps.product_id = p.id
        where p.is_active = true
        group by 1
      `, scopeLoc ? [scopeLoc] : []);
      return rows;
    }));
    return ok(res, result);
  } catch (err) {
    return fail(res, err.message, err.status || 400);
  }
});

// GET /reports/expiry-alerts?days=90[&page=&limit=]
// Ordered by expiry date in SQL; pagination is opt-in (?page=&limit=) — without
// it the full alert list is returned as before.
router.get('/expiry-alerts', async (req, res) => {
  const paged = wantsPagination(req.query);
  const days = Math.min(Math.max(Number(req.query.days) || 90, 1), 365);
  const targetDate = new Date();
  targetDate.setDate(targetDate.getDate() + days);
  const todayStr = new Date().toISOString().split('T')[0];
  const targetStr = targetDate.toISOString().split('T')[0];

  try {
    const scopeLoc = scopeLocationId(req);
    const result = await withTenant(req.user.tenant_schema, async (client) => {
      // expiry_date lives on stock_transactions (multi-lot fields), not stock.
      // There's no per-lot depletion ledger, so a lot's REMAINING quantity is
      // estimated FIFO per (product, warehouse): the warehouse's current on-hand
      // stock.quantity is attributed to its newest receipts first (stock-in AND
      // inbound transfers), so older lots are treated as consumed first. A lot
      // whose estimated remainder is 0 has been used up and is not alerted on.
      const params = [targetStr];
      let locWhere = '';
      if (scopeLoc) { params.push(scopeLoc); locWhere = `and t.to_location_id = $${params.length}`; }
      const baseSql =
        `with receipts as (
           select t.id, t.product_id, t.to_location_id as loc, t.quantity, t.created_at
           from stock_transactions t
           where t.transaction_type in ('in', 'transfer') and t.to_location_id is not null and t.quantity > 0 ${locWhere}
             -- FIFO is partitioned per (product, warehouse), so only products
             -- that have an expiring lot need ranking at all.
             and t.product_id in (
               select e.product_id from stock_transactions e
               where e.transaction_type = 'in' and e.expiry_date is not null and e.expiry_date <= $1
             )
         ),
         ranked as (
           select r.id, r.created_at, r.product_id, r.loc, r.quantity,
                  coalesce(sum(r.quantity) over (
                    partition by r.product_id, r.loc
                    order by r.created_at desc, r.id desc
                    rows between unbounded preceding and 1 preceding
                  ), 0) as newer_qty
           from receipts r
         ),
         alloc as (
           select rk.id, rk.created_at,
                  greatest(0, least(rk.quantity, coalesce(s.quantity, 0) - rk.newer_qty)) as remaining_quantity
           from ranked rk
           left join stock s on s.product_id = rk.product_id and s.location_id = rk.loc
         )
         -- Re-joined on the FULL primary key (id, created_at) — on the partitioned
         -- table a lookup by id alone probed every partition per row; with
         -- created_at each lookup goes to one partition's PK (OPTIMIZATION.txt).
         -- Same rows, same columns, same order.
         select t.*,
                a.remaining_quantity,
                jsonb_build_object('id', p.id, 'name', p.name, 'sku', p.sku, 'image_url', p.image_url) as products,
                case when l.id is null then null else jsonb_build_object('id', l.id, 'name', l.name) end as to_location
         from alloc a
         join stock_transactions t on t.id = a.id and t.created_at = a.created_at
         join products p on p.id = t.product_id
         left join locations l on l.id = t.to_location_id
         where t.transaction_type = 'in' and t.expiry_date is not null and t.expiry_date <= $1
           and a.remaining_quantity > 0`;
      // Soonest expiry first, id as tie-breaker. ?cursor= / ?page= — see
      // utils/keyset.js (no count: it would re-run the FIFO window query).
      let page = null;
      let data;
      if (paged) {
        page = await keysetPage(client, {
          baseSql, params, count: false,
          keys: [{ col: 'expiry_date', dir: 'asc', type: 'date' }, { col: 'id', dir: 'asc', type: 'uuid' }],
          sortId: 'expiry_alerts',
          query: req.query,
          sizes: PAGE_SIZES.reports,
        });
        data = page.rows;
      } else {
        ({ rows: data } = await client.query(`select * from (${baseSql}) b order by b.expiry_date asc, b.id asc`, params));
      }

      const mapped = data.map((s) => {
        const diffMs = new Date(s.expiry_date) - new Date(todayStr);
        const days_until_expiry = Math.floor(diffMs / (1000 * 60 * 60 * 24));
        const remaining = parseFloat(s.remaining_quantity || 0);
        return {
          ...s,
          locations: s.to_location, // Flutter model expects 'locations' key
          // `quantity` is what the client displays — the estimated quantity of
          // this lot still on hand, not what was originally received.
          quantity: remaining,
          remaining_quantity: remaining,
          original_quantity: parseFloat(s.quantity || 0),
          days_until_expiry,
          is_expired: days_until_expiry < 0,
        };
      });
      return page ? { ...page, rows: mapped } : { rows: mapped };
    });
    if (!paged) return ok(res, result.rows);
    return sendKeyset(res, result);
  } catch (err) {
    return fail(res, err.message, err.status || 400);
  }
});

// GET /reports/export/csv?from_date=&to_date=&type=&location_id=&product_id=&category_id=&performed_by=
// Same filters as GET /transactions (and thus Stock Activity / Damaged
// Products reports) — the export always matches whatever's filtered on screen.
router.get('/export/csv', async (req, res) => {
  try {
    const scopeLoc = scopeLocationId(req);
    const rows = await withTenant(req.user.tenant_schema, async (client) => {
      const { where, params } = buildTransactionFilters(req.query, 't', scopeLoc);
      const { rows: data } = await client.query(
        `select t.id, t.transaction_type, t.quantity, t.note, t.created_at,
                p.name as product_name, p.sku as product_sku,
                fl.name as from_location_name, tl.name as to_location_name,
                u.full_name as performed_by_name
         from stock_transactions t
         join products p on p.id = t.product_id
         left join locations fl on fl.id = t.from_location_id
         left join locations tl on tl.id = t.to_location_id
         left join admin_users u on u.id = t.performed_by
         ${where}
         order by t.created_at desc`,
        params
      );
      return data;
    });

    const csvRows = rows.map((t) => ({
      ID: t.id,
      Type: t.transaction_type,
      Product: t.product_name || '',
      SKU: t.product_sku || '',
      Quantity: t.quantity,
      From: t.from_location_name || '',
      To: t.to_location_name || '',
      Note: t.note || '',
      PerformedBy: t.performed_by_name || '',
      Date: t.created_at,
    }));

    const csv = stringify(csvRows, { header: true });
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="vaultiq-report-${Date.now()}.csv"`);
    res.send(csv);
  } catch (err) {
    return fail(res, err.message, err.status || 400);
  }
});

// Shared by /current-stock and its CSV export. `status` computes the same
// classification the Product model's isLowStock/isOutOfStock already use,
// just evaluated per-warehouse (a product's threshold check against ITS
// quantity at that one location) rather than summed tenant-wide.
//
// A manager/staff member's own warehouse always overrides whatever
// location_id/cluster_id they passed (or didn't) — they can only ever see
// their assigned warehouse's current stock, never another one's.
function buildCurrentStockFilters(query, scopeLoc = null) {
  const { location_id, cluster_id, category_id, product_id, status } = query;
  const conditions = [];
  const params = [];
  if (scopeLoc) {
    params.push(scopeLoc);
    conditions.push(`s.location_id = $${params.length}`);
  } else {
    if (location_id) { params.push(location_id); conditions.push(`s.location_id = $${params.length}`); }
    if (cluster_id) { params.push(cluster_id); conditions.push(`l.cluster_id = $${params.length}`); }
  }
  if (category_id) { params.push(category_id); conditions.push(`p.category_id = $${params.length}`); }
  if (product_id) { params.push(product_id); conditions.push(`s.product_id = $${params.length}`); }
  if (query.search) { params.push(likePattern(query.search)); conditions.push(`(p.name ilike $${params.length} or p.sku ilike $${params.length})`); }
  if (status === 'out_of_stock') conditions.push(`${AVAILABLE_SQL} <= 0`);
  else if (status === 'low_stock') conditions.push(`${AVAILABLE_SQL} > 0 and ${AVAILABLE_SQL} <= ${THRESHOLD_SQL}`);
  else if (status === 'in_stock') conditions.push(`${AVAILABLE_SQL} > ${THRESHOLD_SQL}`);
  return { where: conditions.length ? `where ${conditions.join(' and ')}` : '', params };
}

// GET /reports/current-stock?location_id=&cluster_id=&category_id=&product_id=&status=&search=
// Pagination is opt-in (?page=&limit=). When paged, `meta.summary` carries the
// status counts and per-warehouse quantity over the WHOLE filtered set (one
// aggregate query), so the screen's stats/charts stay exact while only one
// page of rows is transferred. Without page/limit the full list is returned
// as before (older app builds).
router.get('/current-stock', async (req, res) => {
  const paged = wantsPagination(req.query);
  try {
    const scopeLoc = scopeLocationId(req);
    const result = await withTenant(req.user.tenant_schema, async (client) => {
      const { where, params } = buildCurrentStockFilters(req.query, scopeLoc);
      const from = `from stock s
         join products p on p.id = s.product_id
         join locations l on l.id = s.location_id
         left join categories c on c.id = p.category_id
         left join clusters cl on cl.id = l.cluster_id
         ${where}`;
      const baseSql = `select s.*,
                jsonb_build_object('id', p.id, 'name', p.name, 'sku', p.sku, 'unit', p.unit, 'low_stock_threshold', p.low_stock_threshold, 'image_url', p.image_url, 'category_id', p.category_id) as products,
                c.name as category_name, c.color as category_color,
                jsonb_build_object('id', l.id, 'name', l.name, 'cluster_id', l.cluster_id) as locations,
                cl.name as cluster_name,
                case when ${AVAILABLE_SQL} <= 0 then 'out_of_stock'
                     when ${AVAILABLE_SQL} <= ${THRESHOLD_SQL} then 'low_stock'
                     else 'in_stock' end as stock_status,
                p.name as __sort_pname, l.name as __sort_lname
         ${from}`;
      if (!paged) {
        const { rows } = await client.query(`select * from (${baseSql}) b order by b.__sort_pname, b.__sort_lname, b.id`, params);
        return { rows: rows.map(({ __sort_pname, __sort_lname, ...r }) => r) };
      }
      // Product, warehouse, id order. ?cursor= / ?page= — see utils/keyset.js.
      // ONE grouped pass (OPTIMIZATION.txt) gives the page total, the status
      // counts and the per-warehouse quantities (was 3 passes: count(*),
      // status counts, per-warehouse sums). Exact: integer counts are summed,
      // total quantity is a numeric window sum.
      let byWh = null;
      const aggregate = async () => {
        const { rows } = await client.query(
          `select l.id as location_id, l.name as location_name, coalesce(sum(s.quantity), 0) as quantity,
                  count(*)::int as n,
                  count(*) filter (where ${AVAILABLE_SQL} <= 0)::int as n_out,
                  count(*) filter (where ${AVAILABLE_SQL} > 0 and ${AVAILABLE_SQL} <= ${THRESHOLD_SQL})::int as n_low,
                  count(*) filter (where ${AVAILABLE_SQL} > ${THRESHOLD_SQL})::int as n_in,
                  coalesce(sum(sum(s.quantity)) over (), 0) as total_quantity
           ${from}
           group by l.id, l.name
           order by 3 desc`,
          params
        );
        byWh = rows;
        return rows.reduce((a, r) => a + r.n, 0);
      };
      const page = await keysetPage(client, {
        baseSql, params,
        countWith: aggregate,
        keys: [
          { col: '__sort_pname', dir: 'asc', type: 'text' },
          { col: '__sort_lname', dir: 'asc', type: 'text' },
          { col: 'id', dir: 'asc', type: 'uuid' },
        ],
        sortId: 'current_stock',
        query: req.query,
        sizes: PAGE_SIZES.reports,
      });
      if (page.firstPage) {
        const sum = (k) => byWh.reduce((a, r) => a + r[k], 0);
        page.meta.summary = {
          total_records: sum('n'),
          in_stock: sum('n_in'),
          low_stock: sum('n_low'),
          out_of_stock: sum('n_out'),
          total_quantity: byWh.length ? byWh[0].total_quantity : 0,
          by_warehouse: byWh.map((r) => ({ location_id: r.location_id, location_name: r.location_name, quantity: r.quantity })),
        };
      }
      return page;
    });
    if (!paged) return ok(res, result.rows);
    return sendKeyset(res, result);
  } catch (err) {
    return fail(res, err.message, err.status || 400);
  }
});

// GET /reports/current-stock/export/csv — same filters as /current-stock
router.get('/current-stock/export/csv', async (req, res) => {
  try {
    const scopeLoc = scopeLocationId(req);
    const rows = await withTenant(req.user.tenant_schema, async (client) => {
      const { where, params } = buildCurrentStockFilters(req.query, scopeLoc);
      const { rows } = await client.query(
        `select p.name as product_name, p.sku as product_sku, c.name as category_name,
                l.name as location_name, s.quantity, s.reserved_quantity, s.in_transit_quantity, s.damaged_quantity,
                p.low_stock_threshold,
                case when ${AVAILABLE_SQL} <= 0 then 'Out of Stock'
                     when ${AVAILABLE_SQL} <= ${THRESHOLD_SQL} then 'Low Stock'
                     else 'In Stock' end as stock_status
         from stock s
         join products p on p.id = s.product_id
         join locations l on l.id = s.location_id
         left join categories c on c.id = p.category_id
         ${where}
         order by p.name asc, l.name asc`,
        params
      );
      return rows;
    });

    const csvRows = rows.map((r) => ({
      Product: r.product_name,
      SKU: r.product_sku,
      Category: r.category_name || '',
      Warehouse: r.location_name,
      Quantity: r.quantity,
      Reserved: r.reserved_quantity,
      InTransit: r.in_transit_quantity,
      Damaged: r.damaged_quantity,
      Threshold: r.low_stock_threshold,
      Status: r.stock_status,
    }));

    const csv = stringify(csvRows, { header: true });
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="current-stock-report-${Date.now()}.csv"`);
    res.send(csv);
  } catch (err) {
    return fail(res, err.message, err.status || 400);
  }
});

// GET /reports/product/:id?period=7d|30d|90d|all
// A manager/staff member gets this same per-product report scoped to just
// their own warehouse's stock and transaction history.
router.get('/product/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { period = '30d', tz } = req.query;
    const scopeLoc = scopeLocationId(req);

    let fromDate = null;
    if (period !== 'all') {
      // Clamped (PERFORMANCE.txt audit): an unbounded value built one timeline
      // bucket per day (period=100000 → 100k objects). The app sends 7d…365d / all.
      const days = Math.min(3650, Math.max(1, parseInt(period, 10) || 30));
      const from = new Date();
      from.setDate(from.getDate() - days);
      fromDate = from.toISOString().split('T')[0];
    }

    const result = await withTenant(req.user.tenant_schema, async (client) => {
      const { rows: productRows } = await client.query(
        `select p.id, p.name, p.sku, p.unit, p.image_url, p.low_stock_threshold,
                c.name as category_name, c.color as category_color
         from products p left join categories c on c.id = p.category_id
         where p.id = $1`,
        [id]
      );
      if (!productRows[0]) return null;
      const product = productRows[0];

      const stockParams = [id];
      let stockWhere = 'where s.product_id = $1';
      if (scopeLoc) { stockParams.push(scopeLoc); stockWhere += ` and s.location_id = $${stockParams.length}`; }
      const { rows: stockData } = await client.query(
        `select s.quantity, s.reserved_quantity, s.location_id, l.id as loc_id, l.name as loc_name
         from stock s join locations l on l.id = s.location_id
         ${stockWhere}`,
        stockParams
      );

      const txParams = [id];
      let txWhere = 'where t.product_id = $1';
      if (fromDate) { txParams.push(fromDate); txWhere += ` and t.created_at >= $${txParams.length}`; }
      if (scopeLoc) { txParams.push(scopeLoc); txWhere += ` and (t.from_location_id = $${txParams.length} or t.to_location_id = $${txParams.length})`; }
      const { rows: transactions } = await client.query(
        `select t.id, t.transaction_type, t.quantity, t.note, t.created_at,
                case when fl.id is null then null else jsonb_build_object('id', fl.id, 'name', fl.name) end as from_location,
                case when tl.id is null then null else jsonb_build_object('id', tl.id, 'name', tl.name) end as to_location,
                u.full_name as performed_by_name
         from stock_transactions t
         left join locations fl on fl.id = t.from_location_id
         left join locations tl on tl.id = t.to_location_id
         left join admin_users u on u.id = t.performed_by
         ${txWhere}
         order by t.created_at desc`,
        txParams
      );

      let totalIn = 0, totalOut = 0, totalTransfer = 0, totalAdjustment = 0;
      const dailyMap = {};
      for (const tx of transactions) {
        const day = toLocalDate(tx.created_at, tz);
        if (!dailyMap[day]) dailyMap[day] = { date: day, stock_in: 0, stock_out: 0 };
        const qty = parseFloat(tx.quantity || 0);
        switch (tx.transaction_type) {
          case 'in': totalIn += qty; dailyMap[day].stock_in += qty; break;
          case 'out': totalOut += qty; dailyMap[day].stock_out += qty; break;
          case 'transfer': totalTransfer += qty; break;
          case 'adjustment': totalAdjustment += qty; break;
        }
      }

      const timeline = [];
      if (fromDate) {
        const endDate = new Date();
        endDate.setHours(23, 59, 59, 999);
        for (let d = new Date(fromDate + 'T00:00:00Z'); d <= endDate; d.setUTCDate(d.getUTCDate() + 1)) {
          const dateStr = d.toISOString().split('T')[0];
          timeline.push(dailyMap[dateStr] || { date: dateStr, stock_in: 0, stock_out: 0 });
        }
      } else {
        Object.values(dailyMap).sort((a, b) => a.date.localeCompare(b.date)).forEach((d) => timeline.push(d));
      }

      const byLocation = stockData
        .map((s) => ({ location_id: s.location_id, location_name: s.loc_name || 'Unknown', quantity: parseFloat(s.quantity || 0) }))
        .sort((a, b) => b.quantity - a.quantity);

      const currentStock = byLocation.reduce((sum, l) => sum + l.quantity, 0);
      const threshold = product.low_stock_threshold ?? 10; // 0 is a real threshold

      return {
        product: {
          id: product.id,
          name: product.name,
          sku: product.sku,
          unit: product.unit,
          image_url: product.image_url,
          low_stock_threshold: threshold,
          category_name: product.category_name || null,
          category_color: product.category_color || '#14B8A6',
        },
        summary: {
          current_stock: currentStock,
          low_stock_threshold: threshold,
          // Low when ANY warehouse in scope is low/out on AVAILABLE stock
          // (per-warehouse alert rule), not when the summed total is.
          // Carried rule: warehouses without a stock row don't count.
          is_low_stock: stockData.some((s) => stockLevel(s, product.low_stock_threshold).stock_level !== 'in_stock'),
          total_in: totalIn,
          total_out: totalOut,
          total_transfer: totalTransfer,
          total_adjustment: totalAdjustment,
          net_movement: totalIn - totalOut,
          transaction_count: transactions.length,
        },
        by_location: byLocation,
        timeline,
        transactions: transactions.slice(0, 50).map((tx) => ({
          id: tx.id,
          transaction_type: tx.transaction_type,
          quantity: tx.quantity,
          note: tx.note || null,
          created_at: tx.created_at,
          from_location: tx.from_location,
          to_location: tx.to_location,
          performed_by: tx.performed_by_name || null,
        })),
      };
    });

    if (!result) return fail(res, 'Product not found', 404);
    return ok(res, result);
  } catch (err) {
    return fail(res, err.message, err.status || 400);
  }
});

// Rounds to 3 decimal places to avoid floating-point drift from repeated +/-
// (stock quantities are numeric(14,3) in Postgres).
function round3(n) {
  return Math.round((n + Number.EPSILON) * 1000) / 1000;
}

// "search" query param → an ILIKE pattern (trimmed, case-insensitive,
// partial; %/_ escaped), or null when blank.
function productSearchLike(raw) {
  const q = String(raw ?? '').trim().slice(0, 100);
  if (!q) return null;
  return `%${q.replace(/[\\%_]/g, '\\$&')}%`;
}

// GET /reports/inventory-movement?from_date=YYYY-MM-DD&to_date=YYYY-MM-DD&product_id=<optional>&tz=<minutes east of UTC>
// Per-product Opening/Stock In/Stock Out/Closing for a custom date range, computed by
// replaying the stock_transactions ledger chronologically per (product, location) and
// summing across locations. 'adjustment' rows store an absolute new quantity (not a
// delta) and 'transfer' rows are written once per location touched, so both are handled
// as location-scoped balance updates rather than naive sums — this keeps
// opening + stock_in - stock_out === closing true even when adjustments occur mid-range.
router.get('/inventory-movement', async (req, res) => {
  const paged = wantsPagination(req.query);
  try {
    const { from_date, to_date, product_id, tz } = req.query;
    if (!from_date || !to_date) return fail(res, 'from_date and to_date are required', 400);
    const searchLike = productSearchLike(req.query.search);

    // Local calendar days in the caller's timezone (`tz` = minutes east of UTC);
    // the whole to_date day is included. See utils/dateRange.js.
    const { fromIso, toExclusiveIso } = resolveDateBounds({ from_date, to_date, tz });
    const fromTime = new Date(fromIso).getTime();
    const toTime = new Date(toExclusiveIso).getTime() - 1; // inclusive upper bound (ms)

    const scopeLoc = scopeLocationId(req);

    const result = await withTenant(req.user.tenant_schema, async (client) => {
      const params = [];
      let where = 'where is_active = true';
      if (product_id) { params.push(product_id); where += ` and id = $${params.length}`; }
      if (searchLike) { params.push(searchLike); where += ` and (name ilike $${params.length} or sku ilike $${params.length})`; }
      // Opt-in pagination over PRODUCTS (?cursor= / ?page=, name then id):
      // only that page's products' ledgers are read and replayed.
      let page = null;
      let products;
      if (paged) {
        page = await keysetPage(client, {
          baseSql: `select id, sku, name, unit from products ${where}`,
          params,
          countSql: `select count(*)::int as count from products ${where}`,
          keys: [{ col: 'name', dir: 'asc', type: 'text' }, { col: 'id', dir: 'asc', type: 'uuid' }],
          sortId: 'inventory_movement',
          query: req.query,
          sizes: PAGE_SIZES.reports,
        });
        products = page.rows;
      } else {
        ({ rows: products } = await client.query(`select id, sku, name, unit from products ${where} order by name, id`, params));
      }
      if (!products.length) return { from_date, to_date, rows: [], page };

      const productIds = products.map((p) => p.id);

      const txParams = [productIds, new Date(toTime).toISOString()];
      let txWhere = 'where product_id = any($1) and created_at <= $2';
      if (scopeLoc) { txParams.push(scopeLoc); txWhere += ` and (from_location_id = $${txParams.length} or to_location_id = $${txParams.length})`; }

      const stockParams = [productIds];
      let stockWhere = 'where product_id = any($1)';
      if (scopeLoc) { stockParams.push(scopeLoc); stockWhere += ` and location_id = $${stockParams.length}`; }

      const [{ rows: transactions }, { rows: stockRows }] = await inOrder(
        () => client.query(
          // id breaks timestamp ties: an 'adjustment' sets an absolute balance,
          // so replay order must be deterministic.
          `select product_id, from_location_id, to_location_id, transaction_type, quantity, created_at
           from stock_transactions
           ${txWhere}
           order by created_at asc, id asc`,
          txParams
        ),
        () => client.query(`select product_id, quantity from stock ${stockWhere}`, stockParams),
      );

      const txByProduct = new Map();
      for (const tx of transactions) {
        if (!txByProduct.has(tx.product_id)) txByProduct.set(tx.product_id, []);
        txByProduct.get(tx.product_id).push(tx);
      }

      const currentStockByProduct = new Map();
      for (const s of stockRows) {
        currentStockByProduct.set(s.product_id, (currentStockByProduct.get(s.product_id) || 0) + parseFloat(s.quantity || 0));
      }

      const rows = products.map((product) => {
        const txs = txByProduct.get(product.id) || [];

        if (!txs.length) {
          const current = round3(currentStockByProduct.get(product.id) || 0);
          return { item_code: product.sku, name: product.name, unit: product.unit, opening: current, stock_in: 0, stock_out: 0, closing: current };
        }

        const locationIds = new Set();
        txs.forEach((t) => {
          if (t.from_location_id) locationIds.add(t.from_location_id);
          if (t.to_location_id) locationIds.add(t.to_location_id);
        });

        let opening = 0, stockIn = 0, stockOut = 0, closing = 0;

        for (const locId of locationIds) {
          const locTxs = txs.filter((t) => t.from_location_id === locId || t.to_location_id === locId);
          let balance = 0;
          let locOpening = 0;
          let openingCaptured = false;

          for (const tx of locTxs) {
            const txTime = new Date(tx.created_at).getTime();
            if (!openingCaptured && txTime >= fromTime) {
              locOpening = balance;
              openingCaptured = true;
            }

            const qty = parseFloat(tx.quantity || 0);
            const before = balance;
            let after = before;
            switch (tx.transaction_type) {
              case 'in':
                if (tx.to_location_id === locId) after = before + qty;
                break;
              case 'out':
                if (tx.from_location_id === locId) after = before - qty;
                break;
              case 'transfer':
                if (tx.to_location_id === locId) after = before + qty;
                else if (tx.from_location_id === locId) after = before - qty;
                break;
              case 'adjustment':
                if (tx.to_location_id === locId) after = qty;
                break;
            }
            balance = after;

            if (txTime >= fromTime && txTime <= toTime) {
              const delta = after - before;
              if (delta > 0) stockIn += delta;
              else if (delta < 0) stockOut += -delta;
            }
          }

          if (!openingCaptured) locOpening = balance;
          opening += locOpening;
          closing += balance;
        }

        return {
          item_code: product.sku,
          name: product.name,
          unit: product.unit,
          opening: round3(opening),
          stock_in: round3(stockIn),
          stock_out: round3(stockOut),
          closing: round3(closing),
        };
      });

      return { from_date, to_date, rows, page };
    });

    const { page, ...body } = result;
    if (paged) return res.status(200).json({ success: true, data: body, meta: page.meta, pagination: page.pagination });
    return ok(res, body);
  } catch (err) {
    return fail(res, err.message, err.status || 400);
  }
});

// GET /reports/inventory-movement/summary
//   ?from_date=&to_date=&group_by=organization|product|warehouse
//   &product_id=&location_id=&tz=
// Returns category totals (for a pie chart: stock_in / stock_out / transfer /
// damaged) plus a table broken down by the chosen dimension. Transfers are
// counted once at organization/product level, but shown on BOTH participating
// warehouses at warehouse level (so each warehouse's real activity is visible).
router.get('/inventory-movement/summary', async (req, res) => {
  try {
    const { from_date, to_date, product_id, location_id, tz } = req.query;
    const searchLike = productSearchLike(req.query.search);
    const groupBy = ['organization', 'product', 'warehouse'].includes(req.query.group_by)
      ? req.query.group_by
      : 'organization';
    if (!from_date || !to_date) return fail(res, 'from_date and to_date are required', 400);
    // Local calendar days in the caller's timezone (`tz`); whole to_date day included.
    const { fromIso, toExclusiveIso } = resolveDateBounds({ from_date, to_date, tz });

    const scopeLoc = scopeLocationId(req); // manager/staff forced to own warehouse
    const effectiveLoc = scopeLoc || location_id || null;

    // Redis cache-aside (utils/cache.js): per tenant + warehouse scope + every
    // query parameter; invalidated by any stock/product/transfer/request write.
    const data = await cachedValue(req, res, { group: 'inventory', resource: 'reports.inventory_movement_summary', scope: scopeLoc || 'all', params: req.query, ttl: cache.TTL.report, lock: true }, () => withTenant(req.user.tenant_schema, async (client) => {
      const params = [fromIso, toExclusiveIso];
      // Archived products are excluded, matching the per-product rows.
      let txFilter = 'created_at >= $1 and created_at < $2 and product_id in (select id from products where is_active = true)';
      if (product_id) { params.push(product_id); txFilter += ` and product_id = $${params.length}`; }
      // Optional name / item-code search: narrows the pie, totals and every
      // breakdown view consistently (filtering happens before aggregation).
      if (searchLike) {
        params.push(searchLike);
        txFilter += ` and product_id in (select id from products where name ilike $${params.length} or sku ilike $${params.length})`;
      }

      const { rows: mv } = await client.query(
        // One scan + LATERAL unpivot (OPTIMIZATION.txt) instead of a materialized
        // CTE read five times by a UNION ALL. Same categories, same location per
        // category, same rows (a two-sided transfer yields transfer_out AND
        // transfer_in).
        `select v.loc, t.product_id, v.cat, sum(t.quantity)::float8 as qty
         from stock_transactions t
         cross join lateral (values
           ('stock_in',     t.transaction_type = 'in'       and t.to_location_id   is not null, t.to_location_id),
           ('stock_out',    t.transaction_type = 'out'      and t.from_location_id is not null, t.from_location_id),
           ('transfer_out', t.transaction_type = 'transfer' and t.from_location_id is not null, t.from_location_id),
           ('transfer_in',  t.transaction_type = 'transfer' and t.to_location_id   is not null, t.to_location_id),
           ('damaged',      t.transaction_type = 'damage', coalesce(t.from_location_id, t.to_location_id))
         ) v(cat, ok, loc)
         where ${txFilter} and v.ok
         group by v.loc, t.product_id, v.cat`,
        params
      );

      // Warehouse scope/filter (a transfer "participates" in a warehouse if it
      // is either side).
      const filtered = effectiveLoc ? mv.filter((r) => r.loc === effectiveLoc) : mv;

      const blank = () => ({ stock_in: 0, stock_out: 0, transfer_out: 0, transfer_in: 0, damaged: 0 });
      const agg = (map, key, r) => {
        if (!map.has(key)) map.set(key, blank());
        map.get(key)[r.cat] += r.qty;
      };

      const grand = blank();
      for (const r of filtered) grand[r.cat] += r.qty;

      // Display categories (transfer counted once at org/product level).
      const toCats = (c, wh) => ({
        stock_in: round3(c.stock_in),
        stock_out: round3(c.stock_out),
        transfer: round3(wh ? c.transfer_out + c.transfer_in : c.transfer_out),
        damaged: round3(c.damaged),
        net: round3(
          wh
            ? c.stock_in + c.transfer_in - c.stock_out - c.transfer_out - c.damaged
            : c.stock_in - c.stock_out - c.damaged
        ),
      });

      // When scoped to a single warehouse (via filter or role), every mode is
      // "within that warehouse", so transfers count as participation (in+out)
      // and net is the warehouse-local change. Otherwise org/product count a
      // transfer once.
      const scoped = !!effectiveLoc;

      const totals = toCats(grand, scoped);

      let rows = [];
      if (groupBy === 'product') {
        const byProd = new Map();
        for (const r of filtered) if (r.product_id) agg(byProd, r.product_id, r);
        if (byProd.size) {
          const ids = [...byProd.keys()];
          const { rows: prods } = await client.query('select id, sku, name from products where id = any($1)', [ids]);
          const pmap = new Map(prods.map((p) => [p.id, p]));
          rows = [...byProd.entries()].map(([id, c]) => ({
            key: id, label: pmap.get(id)?.name || 'Unknown product', sub: pmap.get(id)?.sku || '', ...toCats(c, scoped),
          }));
          rows.sort((a, b) => a.label.localeCompare(b.label));
        }
      } else if (groupBy === 'warehouse') {
        const byLoc = new Map();
        for (const r of filtered) if (r.loc) agg(byLoc, r.loc, r);
        if (byLoc.size) {
          const ids = [...byLoc.keys()];
          const { rows: locs } = await client.query('select id, name from locations where id = any($1)', [ids]);
          const lmap = new Map(locs.map((l) => [l.id, l.name]));
          rows = [...byLoc.entries()].map(([id, c]) => ({
            key: id, label: lmap.get(id) || 'Unknown warehouse', sub: '', ...toCats(c, true),
          }));
          rows.sort((a, b) => a.label.localeCompare(b.label));
        }
      } else {
        rows = [{ key: 'organization', label: 'Organization', sub: '', ...toCats(grand, scoped) }];
      }

      return { group_by: groupBy, from_date, to_date, totals, rows };
    }));

    return ok(res, data);
  } catch (err) {
    return fail(res, err.message, err.status || 400);
  }
});

module.exports = router;
module.exports.buildCurrentStockFilters = buildCurrentStockFilters; // reused by background exports (src/exports)
