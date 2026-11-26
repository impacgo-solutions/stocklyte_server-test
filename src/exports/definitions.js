'use strict';
// Background export definitions — one per EXISTING export (the five legacy
// GET .../export/csv endpoints). Each definition reuses the SAME filter
// builder, warehouse scoping and SQL as its report screen / legacy export,
// so exported rows and totals match what the user sees. Only the delivery
// changes (background job, batched cursor, file), never the meaning.
//
// A definition:
//   label / module          shown in notifications and export history
//   filters                 allow-list: { name: validatorKind }
//   build({ filters, scopeLoc, userId }) -> { sql, params }   (stable ORDER BY)
//   countable               whether count(*) over the query is cheap enough for progress %
//   columns                 [{ header, key, type: 'string'|'number'|'date', width }]
//   map(row)                -> { key: value }
const { buildTransactionFilters } = require('../routes/transactions');
const { buildTransferFilters } = require('../routes/transfers');
const { buildRequestFilters } = require('../routes/productRequests');
const { buildCurrentStockFilters } = require('../routes/reports');
const predictions = require('../routes/predictions');
const { AVAILABLE_SQL, THRESHOLD_SQL } = require('../utils/stockLevel');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TX_TYPES = ['in', 'out', 'transfer', 'adjustment', 'damage', 'damage_restore', 'damage_writeoff'];
const TRANSFER_STATUSES = ['draft', 'requested', 'approved', 'in_transit', 'received', 'rejected', 'cancelled'];
const REQUEST_STATUSES = ['requested', 'assigned', 'accepted', 'rejected', 'escalated', 'fulfilled', 'exhausted', 'cancelled'];
const STOCK_STATUSES = ['in_stock', 'low_stock', 'out_of_stock'];
const RISKS = ['stockout_critical', 'stockout_high', 'overstock', 'no_movement', 'normal'];

// Validator kinds -> (value) => normalized value | throws 'invalid'
const V = {
  uuid: (v) => { if (!UUID_RE.test(String(v))) throw new Error('must be a valid id'); return String(v); },
  date: (v) => {
    const s = String(v);
    if (!DATE_RE.test(s) || Number.isNaN(Date.parse(`${s}T00:00:00Z`))) throw new Error('must be a date YYYY-MM-DD');
    return s;
  },
  tz: (v) => { const n = Number(v); if (!Number.isInteger(n) || n < -840 || n > 840) throw new Error('must be minutes east of UTC'); return String(n); },
  text: (v) => { const s = String(v).trim(); if (s.length > 100) throw new Error('is too long'); return s; },
  int: (min, max) => (v) => { const n = Number(v); if (!Number.isInteger(n) || n < min || n > max) throw new Error(`must be a whole number ${min}–${max}`); return String(n); },
  oneOf: (list) => (v) => { const s = String(v); if (!list.includes(s)) throw new Error(`must be one of ${list.join(', ')}`); return s; },
  listOf: (list) => (v) => {
    const parts = String(v).split(',').map((x) => x.trim()).filter(Boolean);
    if (!parts.length || parts.some((p) => !list.includes(p))) throw new Error(`must be among ${list.join(', ')}`);
    return parts.join(',');
  },
};

const DEFINITIONS = {
  // Same as GET /reports/export/csv (Stock Activity / Damaged Products / Reports hub).
  transactions: {
    label: 'Stock activity report',
    module: 'stock_operations',
    filters: {
      product_id: V.uuid, category_id: V.uuid, type: V.listOf(TX_TYPES), location_id: V.uuid, rack_id: V.uuid,
      performed_by: V.uuid, from_date: V.date, to_date: V.date, tz: V.tz,
    },
    dateRange: ['from_date', 'to_date'],
    countable: true,
    build({ filters, scopeLoc }) {
      const { where, params } = buildTransactionFilters(filters, 't', scopeLoc);
      return {
        sql: `select t.id, t.transaction_type, t.quantity, t.note, t.created_at,
                p.name as product_name, p.sku as product_sku,
                fl.name as from_location_name, tl.name as to_location_name,
                u.full_name as performed_by_name
         from stock_transactions t
         join products p on p.id = t.product_id
         left join locations fl on fl.id = t.from_location_id
         left join locations tl on tl.id = t.to_location_id
         left join admin_users u on u.id = t.performed_by
         ${where}
         order by t.created_at desc, t.id desc`,
        params,
      };
    },
    columns: [
      { header: 'ID', key: 'ID', type: 'string', width: 38 },
      { header: 'Type', key: 'Type', type: 'string', width: 16 },
      { header: 'Product', key: 'Product', type: 'string', width: 32 },
      { header: 'SKU', key: 'SKU', type: 'string', width: 16 },
      { header: 'Quantity', key: 'Quantity', type: 'number', width: 12 },
      { header: 'From', key: 'From', type: 'string', width: 20 },
      { header: 'To', key: 'To', type: 'string', width: 20 },
      { header: 'Note', key: 'Note', type: 'string', width: 30 },
      { header: 'PerformedBy', key: 'PerformedBy', type: 'string', width: 22 },
      { header: 'Date', key: 'Date', type: 'date', width: 20 },
    ],
    map: (t) => ({
      ID: t.id, Type: t.transaction_type, Product: t.product_name || '', SKU: t.product_sku || '',
      Quantity: t.quantity, From: t.from_location_name || '', To: t.to_location_name || '',
      Note: t.note || '', PerformedBy: t.performed_by_name || '', Date: t.created_at,
    }),
  },

  // Same as GET /reports/current-stock/export/csv.
  current_stock: {
    label: 'Current stock report',
    module: 'inventory',
    filters: {
      location_id: V.uuid, cluster_id: V.uuid, category_id: V.uuid, product_id: V.uuid,
      status: V.oneOf(STOCK_STATUSES), search: V.text,
    },
    countable: true,
    build({ filters, scopeLoc }) {
      const { where, params } = buildCurrentStockFilters(filters, scopeLoc);
      return {
        sql: `select p.name as product_name, p.sku as product_sku, c.name as category_name,
                l.name as location_name, s.quantity, s.reserved_quantity, s.in_transit_quantity, s.damaged_quantity,
                p.low_stock_threshold,
                case when ${AVAILABLE_SQL} <= 0 then 'Out of Stock'
                     when ${AVAILABLE_SQL} <= ${THRESHOLD_SQL} then 'Low Stock'
                     else 'In Stock' end as stock_status
         from stock s
         join products p on p.id = s.product_id
         join locations l on l.id = s.location_id
         left join categories c on c.id = p.category_id
         left join clusters cl on cl.id = l.cluster_id
         ${where}
         order by p.name asc, l.name asc, s.id asc`,
        params,
      };
    },
    columns: [
      { header: 'Product', key: 'Product', type: 'string', width: 32 },
      { header: 'SKU', key: 'SKU', type: 'string', width: 16 },
      { header: 'Category', key: 'Category', type: 'string', width: 18 },
      { header: 'Warehouse', key: 'Warehouse', type: 'string', width: 20 },
      { header: 'Quantity', key: 'Quantity', type: 'number', width: 12 },
      { header: 'Reserved', key: 'Reserved', type: 'number', width: 12 },
      { header: 'InTransit', key: 'InTransit', type: 'number', width: 12 },
      { header: 'Damaged', key: 'Damaged', type: 'number', width: 12 },
      { header: 'Threshold', key: 'Threshold', type: 'number', width: 12 },
      { header: 'Status', key: 'Status', type: 'string', width: 14 },
    ],
    map: (r) => ({
      Product: r.product_name, SKU: r.product_sku, Category: r.category_name || '', Warehouse: r.location_name,
      Quantity: r.quantity, Reserved: r.reserved_quantity, InTransit: r.in_transit_quantity, Damaged: r.damaged_quantity,
      Threshold: r.low_stock_threshold, Status: r.stock_status,
    }),
  },

  // Same as GET /transfers/export/csv (one row per transfer item).
  transfers: {
    label: 'Transfer report',
    module: 'stock_transfers',
    filters: {
      status: V.oneOf(TRANSFER_STATUSES), location_id: V.uuid, cluster_id: V.uuid, product_id: V.uuid,
      from_date: V.date, to_date: V.date, q: V.text,
    },
    dateRange: ['from_date', 'to_date'],
    countable: true,
    build({ filters, scopeLoc, userId }) {
      const { where, params } = buildTransferFilters(filters, scopeLoc, userId);
      return {
        sql: `select t.transfer_number, t.status, t.transfer_date, t.reason, t.approval_level,
                sl.name as source_name, dl.name as destination_name,
                p.name as product_name, p.sku as product_sku, ti.quantity,
                ru.full_name as requested_by_name, au.full_name as approved_by_name,
                su.full_name as shipped_by_name, rcu.full_name as received_by_name,
                ru2.full_name as rejected_by_name,
                t.created_at
         from transfers t
         join locations sl on sl.id = t.source_location_id
         join locations dl on dl.id = t.destination_location_id
         join transfer_items ti on ti.transfer_id = t.id
         join products p on p.id = ti.product_id
         left join admin_users ru on ru.id = t.requested_by
         left join admin_users au on au.id = t.approved_by
         left join admin_users su on su.id = t.shipped_by
         left join admin_users rcu on rcu.id = t.received_by
         left join admin_users ru2 on ru2.id = t.rejected_by
         ${where}
         order by t.created_at desc, t.id desc, p.name asc, ti.id asc`,
        params,
      };
    },
    columns: [
      { header: 'Transfer Number', key: 'Transfer Number', type: 'string', width: 18 },
      { header: 'Status', key: 'Status', type: 'string', width: 12 },
      { header: 'Approval Level', key: 'Approval Level', type: 'string', width: 14 },
      { header: 'Transfer Date', key: 'Transfer Date', type: 'date', width: 14 },
      { header: 'Source', key: 'Source', type: 'string', width: 20 },
      { header: 'Destination', key: 'Destination', type: 'string', width: 20 },
      { header: 'Product', key: 'Product', type: 'string', width: 30 },
      { header: 'SKU', key: 'SKU', type: 'string', width: 16 },
      { header: 'Quantity', key: 'Quantity', type: 'number', width: 12 },
      { header: 'Reason', key: 'Reason', type: 'string', width: 24 },
      { header: 'Requested By', key: 'Requested By', type: 'string', width: 20 },
      { header: 'Approved By', key: 'Approved By', type: 'string', width: 20 },
      { header: 'Rejected By', key: 'Rejected By', type: 'string', width: 20 },
      { header: 'Shipped By', key: 'Shipped By', type: 'string', width: 20 },
      { header: 'Received By', key: 'Received By', type: 'string', width: 20 },
      { header: 'Created At', key: 'Created At', type: 'date', width: 20 },
    ],
    map: (r) => ({
      'Transfer Number': r.transfer_number, Status: r.status, 'Approval Level': r.approval_level || '',
      'Transfer Date': r.transfer_date, Source: r.source_name, Destination: r.destination_name,
      Product: r.product_name, SKU: r.product_sku, Quantity: r.quantity, Reason: r.reason || '',
      'Requested By': r.requested_by_name || '', 'Approved By': r.approved_by_name || '',
      'Rejected By': r.rejected_by_name || '', 'Shipped By': r.shipped_by_name || '',
      'Received By': r.received_by_name || '', 'Created At': r.created_at,
    }),
  },

  // Same as GET /product-requests/export/csv.
  product_requests: {
    label: 'Product requests report',
    module: 'product_requests',
    filters: {
      status: V.oneOf(REQUEST_STATUSES), product_id: V.uuid, category_id: V.uuid, location_id: V.uuid,
      cluster_id: V.uuid, from_date: V.date, to_date: V.date, tz: V.tz,
    },
    dateRange: ['from_date', 'to_date'],
    countable: true,
    build({ filters, scopeLoc }) {
      const { where, params } = buildRequestFilters(filters, 'pr', scopeLoc);
      return {
        sql: `select pr.status, pr.quantity, pr.note, pr.cancelled_reason, pr.created_at, pr.resolved_at,
                p.name as product_name, p.sku as product_sku,
                sl.name as source_location_name, tl.name as current_target_location_name,
                u.full_name as requested_by_name
         from product_requests pr
         join products p on p.id = pr.product_id
         join locations sl on sl.id = pr.source_location_id
         left join locations tl on tl.id = pr.current_target_location_id
         left join admin_users u on u.id = pr.requested_by
         ${where}
         order by pr.created_at desc, pr.id desc`,
        params,
      };
    },
    columns: [
      { header: 'Status', key: 'Status', type: 'string', width: 12 },
      { header: 'Product', key: 'Product', type: 'string', width: 30 },
      { header: 'SKU', key: 'SKU', type: 'string', width: 16 },
      { header: 'Quantity', key: 'Quantity', type: 'number', width: 12 },
      { header: 'Source Location', key: 'Source Location', type: 'string', width: 20 },
      { header: 'Current Target', key: 'Current Target', type: 'string', width: 20 },
      { header: 'Requested By', key: 'Requested By', type: 'string', width: 20 },
      { header: 'Note', key: 'Note', type: 'string', width: 28 },
      { header: 'Cancelled Reason', key: 'Cancelled Reason', type: 'string', width: 24 },
      { header: 'Created At', key: 'Created At', type: 'date', width: 20 },
      { header: 'Resolved At', key: 'Resolved At', type: 'date', width: 20 },
    ],
    map: (r) => ({
      Status: r.status, Product: r.product_name, SKU: r.product_sku, Quantity: r.quantity,
      'Source Location': r.source_location_name, 'Current Target': r.current_target_location_name || '',
      'Requested By': r.requested_by_name || '', Note: r.note || '', 'Cancelled Reason': r.cancelled_reason || '',
      'Created At': r.created_at, 'Resolved At': r.resolved_at || '',
    }),
  },

  // Same as GET /predictions/export/csv: same base query, same scoring
  // (rowToPrediction) and the same SQL risk rule as GET /predictions/products.
  predictions: {
    label: 'Product predictions',
    module: 'reports',
    filters: {
      location_id: V.uuid, category_id: V.uuid, product_id: V.uuid, q: V.text, risk: V.oneOf(RISKS),
      horizon: V.int(1, 180), lookback: V.int(7, 365),
    },
    countable: false, // the scoring CTE is the expensive part; don't run it twice
    build({ filters, scopeLoc }) {
      const { lookbackDays, horizonDays } = predictions.readHorizonLookback(filters);
      const locationId = scopeLoc || filters.location_id || null;
      const { sql, params } = predictions.baseQuery(
        { locationId, categoryId: filters.category_id, productId: filters.product_id, q: filters.q }, lookbackDays
      );
      const p = [...params, horizonDays];
      let where = '';
      if (filters.risk) { p.push(filters.risk); where = `where scored.risk = $${p.length}`; }
      return {
        sql: `with base as (${sql}),
              scored as (select b.*, ${predictions.riskSql(p.length - (filters.risk ? 1 : 0))} as risk from base b)
              select * from scored ${where}
              order by scored.product_name asc, scored.location_name asc, scored.product_id, scored.location_id`,
        params: p,
        context: { lookbackDays, horizonDays },
      };
    },
    columns: [
      { header: 'Product', key: 'Product', type: 'string', width: 30 },
      { header: 'SKU', key: 'SKU', type: 'string', width: 16 },
      { header: 'Warehouse', key: 'Warehouse', type: 'string', width: 20 },
      { header: 'CurrentStock', key: 'CurrentStock', type: 'number', width: 14 },
      { header: 'AvgDailyConsumption', key: 'AvgDailyConsumption', type: 'number', width: 20 },
      { header: 'Trend', key: 'Trend', type: 'string', width: 12 },
      { header: 'TrendPct', key: 'TrendPct', type: 'number', width: 12 },
      { header: 'PredictedDemand', key: 'PredictedDemand', type: 'number', width: 16 },
      { header: 'ReorderLevel', key: 'ReorderLevel', type: 'number', width: 14 },
      { header: 'RecommendedReorderQty', key: 'RecommendedReorderQty', type: 'number', width: 22 },
      { header: 'DaysUntilStockout', key: 'DaysUntilStockout', type: 'number', width: 18 },
      { header: 'Risk', key: 'Risk', type: 'string', width: 18 },
      { header: 'HorizonDays', key: 'HorizonDays', type: 'number', width: 12 },
      { header: 'LookbackDays', key: 'LookbackDays', type: 'number', width: 13 },
    ],
    map: (r, ctx) => {
      const p = { ...predictions.rowToPrediction(r, ctx.horizonDays, ctx.lookbackDays), risk: r.risk };
      return {
        Product: p.product_name, SKU: p.product_sku, Warehouse: p.location_name || '', CurrentStock: p.current_stock,
        AvgDailyConsumption: p.avg_daily_consumption, Trend: p.trend, TrendPct: p.trend_pct,
        PredictedDemand: p.predicted_demand, ReorderLevel: p.reorder_level,
        RecommendedReorderQty: p.recommended_reorder_qty, DaysUntilStockout: p.days_until_stockout ?? '',
        Risk: p.risk, HorizonDays: p.horizon_days, LookbackDays: p.lookback_days,
      };
    },
  },
};

/**
 * Validates and normalizes client filters for a report type: unknown keys,
 * malformed ids / dates / enums, and over-long date ranges are rejected
 * (status 400). Returns a new plain object safe to persist and to pass to
 * the (parameterized) filter builder.
 */
function validateFilters(reportType, raw, { maxRangeDays }) {
  const def = DEFINITIONS[reportType];
  if (!def) throw Object.assign(new Error('Unknown report_type'), { status: 400 });
  if (raw !== undefined && (raw === null || typeof raw !== 'object' || Array.isArray(raw))) {
    throw Object.assign(new Error('filters must be an object'), { status: 400 });
  }
  const out = {};
  for (const [k, v] of Object.entries(raw || {})) {
    if (v === undefined || v === null || v === '') continue;
    const validate = def.filters[k];
    if (!validate) throw Object.assign(new Error(`Filter "${k}" is not supported for ${reportType}`), { status: 400 });
    try { out[k] = validate(v); } catch (e) { throw Object.assign(new Error(`Filter "${k}" ${e.message}`), { status: 400 }); }
  }
  if (def.dateRange) {
    const [fromK, toK] = def.dateRange;
    if (out[fromK] && out[toK]) {
      const days = (Date.parse(`${out[toK]}T00:00:00Z`) - Date.parse(`${out[fromK]}T00:00:00Z`)) / 86400000;
      if (days < 0) throw Object.assign(new Error(`${fromK} must be on or before ${toK}`), { status: 400 });
      if (maxRangeDays && days > maxRangeDays) {
        throw Object.assign(new Error(`Date range is limited to ${maxRangeDays} days per export`), { status: 400 });
      }
    }
  }
  return out;
}

module.exports = { DEFINITIONS, validateFilters };
