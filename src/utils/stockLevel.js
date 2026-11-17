'use strict';

// Single definition of the per-warehouse low-stock rule, shared by every read
// path (dashboard summary, /stock/low, products low_stock filter, current-stock
// report, product stock report). The notify_low_stock trigger
// (migrations/035_low_stock_alerts_template.sql) applies the same rule in SQL:
//   available = quantity - reserved_quantity
//   out_of_stock  when available <= 0
//   low_stock     when 0 < available <= threshold
//   in_stock      otherwise
// threshold = products.low_stock_threshold; NULL falls back to 10, 0 is valid.
// "Carried" rule: the rule is applied to existing stock rows ONLY. A product
// with no stock row at a warehouse is not carried there and is never low/out
// there (rows are created by stock-in / received transfers or requests and
// removed only by POST /stock/stop-carrying).

const DEFAULT_THRESHOLD = 10;

function num(v) {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
}

function stockLevel(row, threshold) {
  const t = threshold === null || threshold === undefined ? DEFAULT_THRESHOLD : num(threshold);
  const available = num(row.quantity) - num(row.reserved_quantity);
  let stock_level = 'in_stock';
  if (available <= 0) stock_level = 'out_of_stock';
  else if (available <= t) stock_level = 'low_stock';
  return { available, threshold: t, stock_level };
}

// SQL fragments for queries aliasing stock as `s` and products as `p`.
const AVAILABLE_SQL = '(coalesce(s.quantity, 0) - coalesce(s.reserved_quantity, 0))';
const THRESHOLD_SQL = 'coalesce(p.low_stock_threshold, 10)';

module.exports = { stockLevel, AVAILABLE_SQL, THRESHOLD_SQL, DEFAULT_THRESHOLD };
