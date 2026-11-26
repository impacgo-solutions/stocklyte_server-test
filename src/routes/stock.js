'use strict';
const router = require('express').Router();
const { withTenant } = require('../utils/db');
const authenticate = require('../middleware/auth');
const checkSubscription = require('../middleware/checkSubscription');
const { requireRole, requireMinRole } = require('../middleware/roleCheck');
const idempotency = require('../middleware/idempotency');
const { ok, fail, PAGE_SIZES, wantsPagination, likePattern } = require('../utils/response');
const { keysetPage, sendKeyset } = require('../utils/keyset');
const { scopeLocationId } = require('../utils/reportScope');
const { stockLevel, AVAILABLE_SQL, THRESHOLD_SQL } = require('../utils/stockLevel');

router.use(authenticate, checkSubscription);

// GET /stock
// A manager/staff member is confined to their own warehouse — any
// location_id they pass is ignored in favor of their assigned one, so a
// stray/manipulated filter can't be used to see another warehouse's stock.
// Pagination is opt-in (?page=&limit=, plus ?search= on product name/SKU):
// without either the full filtered list is returned as before, for older
// app builds (the app itself only calls this per product).
router.get('/', async (req, res) => {
  const { product_id, search } = req.query;
  const paged = wantsPagination(req.query);
  try {
    const scopeLoc = scopeLocationId(req);
    const location_id = scopeLoc || req.query.location_id;
    const result = await withTenant(req.user.tenant_schema, async (client) => {
      const conditions = [];
      const params = [];
      if (location_id) { params.push(location_id); conditions.push(`s.location_id = $${params.length}`); }
      if (product_id) { params.push(product_id); conditions.push(`s.product_id = $${params.length}`); }
      if (search) { params.push(likePattern(search)); conditions.push(`(p.name ilike $${params.length} or p.sku ilike $${params.length})`); }
      const where = conditions.length ? `where ${conditions.join(' and ')}` : '';
      const from = `from stock s
         join products p on p.id = s.product_id
         join locations l on l.id = s.location_id
         ${where}`;
      const baseSql = `select s.*,
                jsonb_build_object('id', p.id, 'name', p.name, 'sku', p.sku, 'image_url', p.image_url, 'low_stock_threshold', p.low_stock_threshold) as products,
                jsonb_build_object('id', l.id, 'name', l.name) as locations,
                p.name as __sort_pname, l.name as __sort_lname
         ${from}`;
      if (!paged) {
        const { rows } = await client.query(`select * from (${baseSql}) b order by b.__sort_pname, b.__sort_lname, b.id`, params);
        return { rows: rows.map(({ __sort_pname, __sort_lname, ...r }) => r) };
      }
      // ?cursor= / ?page= — see utils/keyset.js.
      return keysetPage(client, {
        baseSql, params,
        countSql: `select count(*)::int as count ${from}`,
        keys: [{ col: '__sort_pname', dir: 'asc', type: 'text' }, { col: '__sort_lname', dir: 'asc', type: 'text' }, { col: 'id', dir: 'asc', type: 'uuid' }],
        sortId: 'stock',
        query: req.query,
        sizes: PAGE_SIZES.reports,
      });
    });
    if (!paged) return ok(res, result.rows);
    return sendKeyset(res, result);
  } catch (err) {
    return fail(res, err, err.status || 400);
  }
});

// GET /stock/low — per-warehouse low / out-of-stock rows with a
// days-until-stockout forecast. Same rule as the notify_low_stock trigger
// (migrations/035): AVAILABLE = quantity - reserved_quantity; out_of_stock when
// available <= 0, low_stock when available <= threshold (NULL -> 10, 0 valid).
// Archived products are excluded (as on the dashboard summary).
// The low/out rule is evaluated in SQL so only matching rows are ever read
// (previously every stock row in the tenant was loaded and filtered in JS),
// and the 30-day outflow is aggregated in SQL for just those products.
// Ordered most urgent first (lowest available). Pagination is opt-in
// (?page=&limit=); without it the full low list is returned as before.
router.get('/low', async (req, res) => {
  const paged = wantsPagination(req.query);
  try {
    const scopeLoc = scopeLocationId(req);
    const result = await withTenant(req.user.tenant_schema, async (client) => {
      const params = [];
      let where = `where p.is_active = true and ${AVAILABLE_SQL} <= ${THRESHOLD_SQL}`;
      if (scopeLoc) { params.push(scopeLoc); where += ` and s.location_id = $${params.length}`; }
      const from = `from stock s
         join products p on p.id = s.product_id
         join locations l on l.id = s.location_id
         ${where}`;
      const fullSql = `select s.*,
                jsonb_build_object('id', p.id, 'name', p.name, 'sku', p.sku, 'low_stock_threshold', p.low_stock_threshold, 'image_url', p.image_url) as products,
                jsonb_build_object('id', l.id, 'name', l.name) as locations,
                ${AVAILABLE_SQL} as __sort_avail, p.name as __sort_pname
         ${from}`;
      // Paged: the display JSON is built by scalar subqueries, which PostgreSQL
      // evaluates only for the rows that survive ORDER BY … LIMIT (OPTIMIZATION.txt).
      // The join then hashes just id/name/threshold of products instead of every
      // display column — no spill to disk at work_mem 4 MB. Same rows, same JSON.
      const pagedSql = `select s.*,
                (select jsonb_build_object('id', p2.id, 'name', p2.name, 'sku', p2.sku, 'low_stock_threshold', p2.low_stock_threshold, 'image_url', p2.image_url)
                   from products p2 where p2.id = s.product_id) as products,
                (select jsonb_build_object('id', l2.id, 'name', l2.name) from locations l2 where l2.id = s.location_id) as locations,
                ${AVAILABLE_SQL} as __sort_avail, p.name as __sort_pname
         ${from}`;

      // Most urgent first: lowest available, then product name, then id.
      let page;
      if (paged) {
        page = await keysetPage(client, {
          baseSql: pagedSql, params,
          countSql: `select count(*)::int as count ${from}`,
          keys: [
            { col: '__sort_avail', dir: 'asc', type: 'numeric' },
            { col: '__sort_pname', dir: 'asc', type: 'text' },
            { col: 'id', dir: 'asc', type: 'uuid' },
          ],
          sortId: 'stock_low',
          query: req.query,
          sizes: PAGE_SIZES.reports,
        });
      } else {
        const { rows } = await client.query(`select * from (${fullSql}) b order by b.__sort_avail, b.__sort_pname, b.id`, params);
        page = { rows: rows.map(({ __sort_avail, __sort_pname, ...r }) => r) };
      }

      const low = page.rows
        .map((s) => ({ ...s, ...stockLevel(s, s.products?.low_stock_threshold) }))
        .filter((s) => s.stock_level !== 'in_stock');
      if (low.length === 0) return { ...page, rows: [] };

      const productIds = [...new Set(low.map((s) => s.product_id))];
      const thirtyDaysAgo = new Date();
      thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

      const movementParams = [productIds, thirtyDaysAgo.toISOString()];
      let movementWhere = "where product_id = any($1) and transaction_type = 'out' and created_at >= $2";
      if (scopeLoc) { movementParams.push(scopeLoc); movementWhere += ` and from_location_id = $${movementParams.length}`; }
      const { rows: movements } = await client.query(
        `select product_id, coalesce(sum(quantity), 0) as quantity
         from stock_transactions ${movementWhere}
         group by product_id`,
        movementParams
      );

      const outflowByProduct = {};
      movements.forEach((m) => {
        outflowByProduct[m.product_id] = parseFloat(m.quantity) || 0;
      });

      const rows = low.map((s) => {
        const totalOut30d = outflowByProduct[s.product_id] || 0;
        const avgDailyOut = totalOut30d / 30;
        const days_remaining = avgDailyOut > 0 ? Math.max(0, Math.floor(s.available / avgDailyOut)) : null;
        return { ...s, avg_daily_out: avgDailyOut, days_remaining };
      });
      return { ...page, rows };
    });
    if (!paged) return ok(res, result.rows);
    return sendKeyset(res, result);
  } catch (err) {
    return fail(res, err, err.status || 400);
  }
});

// ─── helpers ────────────────────────────────────────────────────────────────

function round3(n) { return Math.round(n * 1000) / 1000; }

// Maps integrity errors raised by Postgres (CHECK / FK / guard trigger) to a
// clean 4xx instead of leaking raw constraint text. Business-rule exceptions
// raised inside the stock SQL functions (plpgsql RAISE, SQLSTATE P0001)
// already carry a user-facing message and keep the default 400.
function stockError(res, err) {
  if (err.status) return fail(res, err, err.status);
  if (err.code === '23514') {
    return fail(res, 'This change would leave stock negative or below the quantity reserved for open requests/transfers', 409);
  }
  if (err.code === '23503') return fail(res, 'Product, location or rack not found', 404);
  if (err.code === '22P02') return fail(res, 'Invalid id or number format', 400);
  return fail(res, err, 400);
}

// Warehouse-level access control: the tenant admin can act on any location;
// a manager or staff member is confined to the single location they're
// assigned to (their JWT's location_id) — they can't move stock at a
// warehouse they don't belong to, even though the product catalog itself
// stays tenant-wide (categories/products are intentionally not scoped here).
function assertLocationAccess(req, ...locationIds) {
  if (req.user.role === 'admin') return;
  const allowed = locationIds.filter(Boolean).every((id) => id === req.user.location_id);
  if (!req.user.location_id || !allowed) {
    throw Object.assign(new Error('You do not have access to this warehouse'), { status: 403 });
  }
}

// ─── POST /stock/in ─────────────────────────────────────────────────────────
// Accepts either:
//   a) Multi-lot:  { product_id, location_id, supplier_name?, note?, lots: [{quantity, batch_number?, expiry_date?}, …] }
//   b) Single lot: { product_id, location_id, quantity, batch_number?, supplier_name?, expiry_date?, note? }
router.post('/in', requireMinRole('staff'), idempotency, async (req, res) => {
  const { product_id, quantity, note, batch_number, supplier_name, expiry_date, lots, rack_id } = req.body;
  // A manager/staff member almost always means their own warehouse — default
  // to it when omitted so the client doesn't have to ask them to pick it.
  // Explicit values (including an admin acting elsewhere) still flow through
  // untouched and are still checked by assertLocationAccess below.
  const location_id = req.body.location_id || req.user.location_id;
  if (!product_id || !location_id) return fail(res, 'product_id and location_id are required');

  let resolvedLots;
  if (Array.isArray(lots) && lots.length > 0) {
    resolvedLots = lots.map((l) => ({
      quantity: Number(String(l.quantity).trim()),
      batch_number: l.batch_number || null,
      expiry_date: l.expiry_date || null,
    }));
  } else if (quantity) {
    resolvedLots = [{ quantity: Number(String(quantity).trim()), batch_number: batch_number || null, expiry_date: expiry_date || null }];
  } else {
    return fail(res, 'quantity or lots array is required');
  }

  if (resolvedLots.some((l) => !Number.isFinite(l.quantity) || l.quantity <= 0 || l.quantity > 10000000)) {
    return fail(res, 'All lot quantities must be positive numbers');
  }

  const totalQuantity = round3(resolvedLots.reduce((s, l) => s + l.quantity, 0));

  try {
    assertLocationAccess(req, location_id);
    const lastResult = await withTenant(req.user.tenant_schema, req.user.id, async (client) => {
      let last = null;
      for (const lot of resolvedLots) {
        const { rows } = await client.query(
          `select stock_in_lot($1,$2,$3,$4,$5,$6,$7,$8,$9) as result`,
          [product_id, location_id, lot.quantity, note || null, req.user.id, lot.batch_number, supplier_name || null, lot.expiry_date, rack_id || null]
        );
        last = rows[0].result;
      }
      return last;
    });
    return ok(res, { ...lastResult, total_quantity: totalQuantity, lots_count: resolvedLots.length }, 201);
  } catch (err) {
    return stockError(res, err);
  }
});

// ─── POST /stock/in/batch — continuous-scan receiving ───────────────────────
// { location_id?, supplier_name?, note?, lines: [{ product_id, quantity,
//   batch_number?, expiry_date?, rack_id?, note? }, …] }
// All lines are booked in ONE transaction through the same stock_in_lot()
// used by POST /stock/in: either every line is received or none is, so a
// retry can never double-book half a delivery. Send X-Idempotency-Key — a
// retry of a request that already succeeded replays the stored response.
// On failure the response names the offending line (failed_line, 0-based).
const MAX_BATCH_LINES = 200;
router.post('/in/batch', requireMinRole('staff'), idempotency, async (req, res) => {
  const { lines, note, supplier_name } = req.body;
  const location_id = req.body.location_id || req.user.location_id;
  if (!location_id) return fail(res, 'location_id is required');
  if (!Array.isArray(lines) || lines.length === 0) return fail(res, 'lines must be a non-empty array');
  if (lines.length > MAX_BATCH_LINES) return fail(res, `At most ${MAX_BATCH_LINES} lines per batch`);

  const parsed = [];
  for (const [i, l] of lines.entries()) {
    const qty = Number(String(l?.quantity ?? '').trim());
    if (!l || !l.product_id) return res.status(400).json({ success: false, error: `Line ${i + 1}: product_id is required`, failed_line: i });
    if (!Number.isFinite(qty) || qty <= 0 || qty > 10000000) {
      return res.status(400).json({ success: false, error: `Line ${i + 1}: quantity must be a positive number within range`, failed_line: i });
    }
    parsed.push({
      product_id: l.product_id,
      quantity: round3(qty),
      batch_number: l.batch_number || null,
      expiry_date: l.expiry_date || null,
      rack_id: l.rack_id || null,
      note: l.note || note || null,
    });
  }

  let current = -1;
  try {
    assertLocationAccess(req, location_id);
    const results = await withTenant(req.user.tenant_schema, req.user.id, async (client) => {
      const out = [];
      for (const [i, l] of parsed.entries()) {
        current = i;
        const { rows } = await client.query(
          `select stock_in_lot($1,$2,$3,$4,$5,$6,$7,$8,$9) as result`,
          [l.product_id, location_id, l.quantity, l.note, req.user.id, l.batch_number, supplier_name || null, l.expiry_date, l.rack_id]
        );
        out.push({ line: i, product_id: l.product_id, quantity: l.quantity, result: rows[0].result });
      }
      return out;
    });
    const total = round3(parsed.reduce((s, l) => s + l.quantity, 0));
    return ok(res, { location_id, lines: results, lines_count: results.length, total_quantity: total }, 201);
  } catch (err) {
    if (current >= 0) {
      // Same status mapping as stockError(), plus which line broke the batch.
      let status = err.status || 400;
      let message = err.message;
      if (err.code === '23514') { status = 409; message = 'This change would leave stock negative or below the quantity reserved for open requests/transfers'; }
      else if (err.code === '23503') { status = 404; message = 'Product, location or rack not found'; }
      else if (err.code === '22P02') { message = 'Invalid id or number format'; }
      return res.status(status).json({ success: false, error: `Line ${current + 1}: ${message}`, failed_line: current });
    }
    return stockError(res, err);
  }
});

// ─── POST /stock/out ─────────────────────────────────────────────────────────
router.post('/out', requireMinRole('staff'), idempotency, async (req, res) => {
  const { product_id, quantity, note, rack_id } = req.body;
  const location_id = req.body.location_id || req.user.location_id;
  if (!product_id || !location_id || quantity == null) {
    return fail(res, 'product_id, location_id, quantity required');
  }
  const qty = Number(String(quantity).trim());
  if (!Number.isFinite(qty) || qty <= 0 || qty > 10000000) return fail(res, 'quantity must be a positive number within range');

  try {
    assertLocationAccess(req, location_id);
    const result = await withTenant(req.user.tenant_schema, req.user.id, async (client) => {
      const { rows } = await client.query(
        `select stock_out($1,$2,$3,$4,$5,$6) as result`,
        [product_id, location_id, round3(qty), note || null, req.user.id, rack_id || null]
      );
      return rows[0].result;
    });
    return ok(res, result || { product_id, location_id, quantity: qty });
  } catch (err) {
    return stockError(res, err);
  }
});

// ─── POST /stock/transfer ────────────────────────────────────────────────────
// A manager/staff member may initiate a transfer only if their own warehouse
// is one side of it (the source giving stock away, or the destination
// receiving it) — never as a third party moving stock between two other
// warehouses they have no assignment to.
router.post('/transfer', requireMinRole('staff'), idempotency, async (req, res) => {
  const { product_id, to_location_id, quantity, note, from_rack_id, to_rack_id } = req.body;
  // Default the FROM side to the caller's own warehouse — the destination is
  // always a deliberate choice and is never defaulted.
  const from_location_id = req.body.from_location_id || req.user.location_id;
  if (!product_id || !from_location_id || !to_location_id || quantity == null) {
    return fail(res, 'product_id, from_location_id, to_location_id, quantity required');
  }
  if (from_location_id === to_location_id) return fail(res, 'Source and destination must differ');

  const qty = Number(String(quantity).trim());
  if (!Number.isFinite(qty) || qty <= 0 || qty > 10000000) return fail(res, 'quantity must be a positive number within range');

  try {
    // A direct stock move takes stock OUT of the source immediately, so only an
    // admin — or someone based at the SOURCE warehouse — may initiate it. Being
    // the destination is not enough (that would let anyone pull another
    // warehouse's stock); cross-warehouse pulls go through the approved transfer
    // workflow instead.
    if (req.user.role !== 'admin' && req.user.location_id !== from_location_id) {
      throw Object.assign(
        new Error('You can only move stock out of your own warehouse'),
        { status: 403 }
      );
    }
    const result = await withTenant(req.user.tenant_schema, req.user.id, async (client) => {
      const { rows } = await client.query(
        `select transfer_stock($1,$2,$3,$4,$5,$6,$7,$8) as result`,
        [product_id, from_location_id, to_location_id, round3(qty), note || null, req.user.id, from_rack_id || null, to_rack_id || null]
      );
      return rows[0].result;
    });
    return ok(res, result || { transferred: true, quantity: qty });
  } catch (err) {
    return stockError(res, err);
  }
});

// ─── POST /stock/adjust ──────────────────────────────────────────────────────
router.post('/adjust', requireRole('admin'), async (req, res) => {
  const { product_id, location_id, quantity, note } = req.body;
  if (!product_id || !location_id || quantity === undefined) {
    return fail(res, 'product_id, location_id, quantity required');
  }
  const qty = Number(String(quantity).trim());
  if (!Number.isFinite(qty) || qty < 0 || qty > 10000000) return fail(res, 'quantity must be zero or positive within range');

  try {
    const newQty = round3(qty);
    const result = await withTenant(req.user.tenant_schema, req.user.id, async (client) => {
      // Lost-update fix. A brand-new row is created atomically (ON CONFLICT DO
      // NOTHING, so two concurrent first adjusts can't both insert). Otherwise
      // the existing row is locked FOR UPDATE before it is read, so a concurrent
      // stock-in/out or another adjust can't interleave between read and write.
      const { rows: inserted } = await client.query(
        `insert into stock (product_id, location_id, quantity) values ($1, $2, $3)
         on conflict (product_id, location_id) do nothing
         returning *`,
        [product_id, location_id, newQty]
      );
      let result = inserted[0];
      if (!result) {
        const { rows: lockedRows } = await client.query(
          'select id, quantity, reserved_quantity from stock where product_id = $1 and location_id = $2 for update',
          [product_id, location_id]
        );
        const current = lockedRows[0];

        // Units reserved for open product requests / transfers must stay on hand
        // (available = quantity - reserved_quantity can never go negative).
        if (newQty < parseFloat(current.reserved_quantity)) {
          throw Object.assign(
            new Error(`Cannot set quantity to ${newQty}: ${current.reserved_quantity} unit(s) are reserved for open product requests/transfers. Reject or cancel those first.`),
            { status: 409 }
          );
        }

        const { rows } = await client.query('update stock set quantity = $2 where id = $1 returning *', [current.id, newQty]);
        result = rows[0];
      }

      await client.query(
        `insert into stock_transactions (product_id, to_location_id, transaction_type, quantity, note, performed_by)
         values ($1,$2,'adjustment',$3,$4,$5)`,
        [product_id, location_id, newQty, note || 'Manual adjustment', req.user.id]
      );

      return result;
    });
    return ok(res, result);
  } catch (err) {
    return stockError(res, err);
  }
});

// ─── POST /stock/damage — report available stock as damaged ────────────────
router.post('/damage', requireMinRole('staff'), idempotency, async (req, res) => {
  const { product_id, quantity, note, rack_id } = req.body;
  const location_id = req.body.location_id || req.user.location_id;
  if (!product_id || !location_id || quantity == null) {
    return fail(res, 'product_id, location_id, quantity required');
  }
  const qty = Number(String(quantity).trim());
  if (!Number.isFinite(qty) || qty <= 0 || qty > 10000000) return fail(res, 'quantity must be a positive number within range');

  try {
    assertLocationAccess(req, location_id);
    await withTenant(req.user.tenant_schema, req.user.id, async (client) => {
      await client.query('select report_damaged_stock($1,$2,$3,$4,$5,$6)', [product_id, location_id, round3(qty), req.user.id, note || null, rack_id || null]);
    });
    return ok(res, { reported: true, quantity: qty });
  } catch (err) {
    return stockError(res, err);
  }
});

// ─── POST /stock/damage/restore — damaged stock turns out fine, return to available ──
router.post('/damage/restore', requireMinRole('staff'), idempotency, async (req, res) => {
  const { product_id, quantity, note, rack_id } = req.body;
  const location_id = req.body.location_id || req.user.location_id;
  if (!product_id || !location_id || quantity == null) {
    return fail(res, 'product_id, location_id, quantity required');
  }
  const qty = Number(String(quantity).trim());
  if (!Number.isFinite(qty) || qty <= 0 || qty > 10000000) return fail(res, 'quantity must be a positive number within range');

  try {
    assertLocationAccess(req, location_id);
    await withTenant(req.user.tenant_schema, req.user.id, async (client) => {
      await client.query('select restore_damaged_stock($1,$2,$3,$4,$5,$6)', [product_id, location_id, round3(qty), req.user.id, note || null, rack_id || null]);
    });
    return ok(res, { restored: true, quantity: qty });
  } catch (err) {
    return stockError(res, err);
  }
});

// ─── POST /stock/stop-carrying — admin: this warehouse no longer carries ────
// A product is "carried" at a warehouse exactly when a stock row exists for
// the pair (created by stock-in / a received transfer or request); only
// carried pairs count toward low / out-of-stock (utils/stockLevel.js and the
// notify_low_stock trigger). This removes an EMPTY stock row so the pair stops
// being reported as out of stock. A later stock-in / receive re-creates the
// row, making the product carried again.
//
// Hard delete is safe: no FK references stock rows (stock_transactions,
// rack_stock, bin_stock, requests and transfers reference product/location,
// so history stays intact), and guard_stock_row_delete still refuses to drop
// a row that holds any units. The audit_stock trigger writes the audit_log
// 'delete' row (old row + performed_by).
router.post('/stop-carrying', requireRole('admin'), async (req, res) => {
  const { product_id, location_id } = req.body;
  if (!product_id || !location_id) return fail(res, 'product_id and location_id are required');
  const conflict = (msg) => Object.assign(new Error(msg), { status: 409 });
  try {
    const result = await withTenant(req.user.tenant_schema, req.user.id, async (client) => {
      const { rows } = await client.query(
        'select * from stock where product_id = $1 and location_id = $2 for update',
        [product_id, location_id]
      );
      const s = rows[0];
      if (!s) throw Object.assign(new Error('This warehouse does not carry this product'), { status: 404 });
      const held = ['quantity', 'reserved_quantity', 'in_transit_quantity', 'damaged_quantity']
        .filter((k) => parseFloat(s[k] || 0) !== 0);
      if (held.length) {
        throw conflict(`Cannot stop carrying: this warehouse still holds stock (on hand ${s.quantity}, reserved ${s.reserved_quantity}, in transit ${s.in_transit_quantity}, damaged ${s.damaged_quantity})`);
      }
      const { rows: alloc } = await client.query(
        `select (select count(*) from rack_stock rs join racks r on r.id = rs.rack_id
                  where rs.product_id = $1 and r.location_id = $2 and rs.quantity <> 0)::int as racks,
                (select count(*) from bin_stock bs join bins b on b.id = bs.bin_id join racks r on r.id = b.rack_id
                  where bs.product_id = $1 and r.location_id = $2 and bs.quantity <> 0)::int as bins`,
        [product_id, location_id]
      );
      if (alloc[0].racks || alloc[0].bins) {
        throw conflict('Cannot stop carrying: rack/bin allocations still exist for this product at this warehouse');
      }
      const { rows: open } = await client.query(
        `select (select count(*) from product_requests
                  where product_id = $1 and (source_location_id = $2 or current_target_location_id = $2)
                    and status not in ('fulfilled', 'exhausted', 'cancelled'))::int as requests,
                (select count(distinct t.id) from transfers t join transfer_items ti on ti.transfer_id = t.id
                  where ti.product_id = $1 and (t.source_location_id = $2 or t.destination_location_id = $2)
                    and t.status not in ('received', 'rejected', 'cancelled'))::int as transfers`,
        [product_id, location_id]
      );
      if (open[0].requests || open[0].transfers) {
        throw conflict(`Cannot stop carrying: ${open[0].requests} open product request(s) and ${open[0].transfers} open transfer(s) involve this product at this warehouse`);
      }
      await client.query('delete from stock where id = $1', [s.id]);
      const { rowCount: resolved } = await client.query(
        `update stock_alerts set resolved_at = now()
          where product_id = $1 and location_id = $2 and resolved_at is null`,
        [product_id, location_id]
      );
      return { product_id, location_id, stopped_carrying: true, alerts_resolved: resolved };
    });
    return ok(res, result);
  } catch (err) {
    return stockError(res, err);
  }
});

// ─── POST /stock/damage/writeoff — damaged stock permanently removed ───────
router.post('/damage/writeoff', requireRole('admin'), idempotency, async (req, res) => {
  const { product_id, location_id, quantity, note } = req.body;
  if (!product_id || !location_id || quantity == null) {
    return fail(res, 'product_id, location_id, quantity required');
  }
  const qty = Number(String(quantity).trim());
  if (!Number.isFinite(qty) || qty <= 0 || qty > 10000000) return fail(res, 'quantity must be a positive number within range');

  try {
    await withTenant(req.user.tenant_schema, req.user.id, async (client) => {
      await client.query('select writeoff_damaged_stock($1,$2,$3,$4,$5)', [product_id, location_id, round3(qty), req.user.id, note || null]);
    });
    return ok(res, { written_off: true, quantity: qty });
  } catch (err) {
    return stockError(res, err);
  }
});

module.exports = router;
