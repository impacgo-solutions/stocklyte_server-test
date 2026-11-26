'use strict';
const router = require('express').Router();
const multer = require('multer');
const { supabase } = require('../utils/supabase');
const { withTenant } = require('../utils/db');
const authenticate = require('../middleware/auth');
const checkSubscription = require('../middleware/checkSubscription');
const { requireRole, requireMinRole } = require('../middleware/roleCheck');
const { ok, fail, PAGE_SIZES, likePattern } = require('../utils/response');
const { keysetPage, sendKeyset } = require('../utils/keyset');
const { scopeLocationId } = require('../utils/reportScope');
const { AVAILABLE_SQL, THRESHOLD_SQL } = require('../utils/stockLevel');
const { normalizeBarcode, barcodeVariants } = require('../utils/barcode');

const ALLOWED_MIME = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_MIME.has(file.mimetype)) {
      return cb(new Error('Only JPEG, PNG, and WebP images are allowed'));
    }
    cb(null, true);
  },
});

router.use(authenticate, checkSubscription);

// Warehouse whose stock rows a caller may see on product reads (see
// attachRelations). Same rule as scopeLocationId(): null for admin/viewer;
// a manager/staff member's own location_id. A manager/staff account with no
// warehouse assigned sees the catalogue with no stock rows at all (an
// impossible location id) rather than a 403, so product pickers still work.
const NO_LOCATION = '00000000-0000-0000-0000-000000000000';
function stockScope(req) {
  try {
    return scopeLocationId(req);
  } catch (_) {
    return NO_LOCATION;
  }
}

// Attaches `categories` (single object or null) and `stock` (array, joined with
// location name) to a batch of product rows the same shape the Flutter models expect.
//
// `scopeLoc` (from stockScope(req)) confines the stock rows to a single
// warehouse: a manager/staff member still sees the whole product catalogue
// (name, SKU, … — they need it to stock in / request new products) but only
// their own warehouse's quantities, never another warehouse's stock rows.
// null = tenant-wide (admin / viewer) — every warehouse's rows.
async function attachRelations(client, products, scopeLoc = null) {
  const productIds = products.map((p) => p.id);
  let categoryById = {};
  let stockByProduct = {};

  const categoryIds = [...new Set(products.map((p) => p.category_id).filter(Boolean))];
  if (categoryIds.length > 0) {
    const { rows } = await client.query('select * from categories where id = any($1)', [categoryIds]);
    categoryById = Object.fromEntries(rows.map((c) => [c.id, c]));
  }

  if (productIds.length > 0) {
    const params = [productIds];
    let where = 'where s.product_id = any($1)';
    if (scopeLoc) { params.push(scopeLoc); where += ` and s.location_id = $${params.length}`; }
    const { rows } = await client.query(
      `select s.*, l.name as location_name
       from stock s join locations l on l.id = s.location_id
       ${where}`,
      params
    );
    for (const s of rows) {
      (stockByProduct[s.product_id] ||= []).push({
        id: s.id,
        product_id: s.product_id,
        location_id: s.location_id,
        quantity: s.quantity,
        reserved_quantity: s.reserved_quantity,
        in_transit_quantity: s.in_transit_quantity,
        damaged_quantity: s.damaged_quantity,
        updated_at: s.updated_at,
        locations: { name: s.location_name },
      });
    }
  }

  return products.map((p) => ({
    ...p,
    categories: p.category_id ? categoryById[p.category_id] || null : null,
    stock: stockByProduct[p.id] || [],
  }));
}

// low_stock_threshold is an integer column whose default is 10. A threshold of
// 0 is legitimate ("only alert when completely out"), so it must never be
// coerced with `|| 10`. Returns { value } (null = not provided / blank) or
// { error }.
function parseThreshold(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return { value: null };
  const n = Number(String(raw).trim());
  if (!Number.isInteger(n) || n < 0 || n > 1000000000) {
    return { error: 'low_stock_threshold must be a whole number of zero or more' };
  }
  return { value: n };
}

// A product can only be assigned to a category that exists and is active —
// prevents a retired/deleted category id sticking around on new or edited
// products.
async function assertActiveCategory(client, categoryId) {
  if (!categoryId) return;
  const { rows } = await client.query('select is_active from categories where id = $1', [categoryId]);
  if (!rows[0]) {
    throw Object.assign(new Error('Category not found'), { status: 400 });
  }
  if (rows[0].is_active === false) {
    throw Object.assign(new Error('Cannot assign a product to an inactive category'), { status: 400 });
  }
}

// Supported orders for GET /products?sort=. `newest` (default) uses
// products_created_id_idx, `name*` products_name_id_idx. `sku` is nullable
// (NULL SKUs sort last); `name_desc` mixes directions (name desc, id asc).
const PRODUCT_SORTS = {
  newest: [{ col: 'created_at', dir: 'desc', type: 'timestamptz' }, { col: 'id', dir: 'desc', type: 'uuid' }],
  name: [{ col: 'name', dir: 'asc', type: 'text' }, { col: 'id', dir: 'asc', type: 'uuid' }],
  name_desc: [{ col: 'name', dir: 'desc', type: 'text' }, { col: 'id', dir: 'asc', type: 'uuid' }],
  sku: [{ col: 'sku', dir: 'asc', type: 'text', nullable: true }, { col: 'id', dir: 'asc', type: 'uuid' }],
};

// GET /products — search, filter, paginate (?cursor= / ?page=, ?sort=)
router.get('/', async (req, res) => {
  // archived=true lists ONLY archived (is_active = false) products, so the
  // app's "Archived" view can page server-side; active=false (legacy) still
  // returns active + archived together.
  const { search, category_id, low_stock, active = 'true', archived } = req.query;
  // ?sort= is whitelisted; every sort ends in the unique id tie-breaker.
  const sortName = PRODUCT_SORTS[req.query.sort] ? req.query.sort : 'newest';
  const scopeLoc = stockScope(req);
  // A manager/staff member's location_id filter is pinned to their own
  // warehouse — filtering by another warehouse would reveal which products
  // it carries. Their low-stock flag is evaluated on their warehouse only
  // (attachRelations already dropped every other warehouse's rows).
  const location_id = req.query.location_id ? (scopeLoc || req.query.location_id) : undefined;
  // Every filter — including the stock-dependent location_id / low_stock ones —
  // is evaluated in SQL (EXISTS sub-queries on the indexed stock table), so
  // only ONE page of products is ever read, counted with the same WHERE.

  try {
    const result = await withTenant(req.user.tenant_schema, async (client) => {
      const conditions = [];
      const params = [];
      if (archived === 'true') {
        conditions.push('p.is_active = false');
      } else if (active === 'true') {
        conditions.push('p.is_active = true');
      }
      if (search) {
        params.push(likePattern(search));
        conditions.push(`(p.name ILIKE $${params.length} OR p.sku ILIKE $${params.length} OR p.barcode ILIKE $${params.length})`);
      }
      if (category_id) {
        params.push(category_id);
        conditions.push(`p.category_id = $${params.length}`);
      }
      if (location_id) {
        // "Carried" at that warehouse = has a stock row there.
        params.push(location_id);
        conditions.push(`exists (select 1 from stock s where s.product_id = p.id and s.location_id = $${params.length})`);
      }
      if (low_stock === 'true') {
        // Per-warehouse rule (same as the low-stock alerts, migrations/035 and
        // utils/stockLevel.js): a product is low when ANY warehouse row in the
        // caller's scope has available (quantity - reserved) <= threshold.
        // Manager/staff: their own warehouse only; admin/viewer: every one.
        // Only existing stock rows count ("carried" rule).
        let scopeSql = '';
        if (scopeLoc) { params.push(scopeLoc); scopeSql = ` and s.location_id = $${params.length}`; }
        conditions.push(`exists (select 1 from stock s where s.product_id = p.id${scopeSql} and ${AVAILABLE_SQL} <= ${THRESHOLD_SQL})`);
      }
      const where = conditions.length ? `where ${conditions.join(' and ')}` : '';

      // Cursor (keyset) pagination — see utils/keyset.js. ?page= still works.
      const page = await keysetPage(client, {
        baseSql: `select p.* from products p ${where}`,
        params,
        countSql: `select count(*)::int as count from products p ${where}`,
        keys: PRODUCT_SORTS[sortName],
        sortId: `products:${sortName}`,
        query: req.query,
        sizes: PAGE_SIZES.default,
      });
      page.rows = page.rows.length ? await attachRelations(client, page.rows, scopeLoc) : [];
      return page;
    });

    return sendKeyset(res, result);
  } catch (err) {
    return fail(res, err);
  }
});

// GET /products/barcode/:barcode
// The scanned value is normalized (trim, AIM prefix like "]C1", control chars
// incl. GS1 FNC1) and UPC-A / EAN-13-with-leading-0 spellings are treated as
// the same code. If no barcode matches, an exact (case-insensitive) SKU match
// is used — manual entry and labels often carry the SKU.
// Archived (is_active = false) products are excluded — scanning an archived
// item's barcode must not resurrect it into stock flows — unless the caller
// passes ?include_archived=true (the app does, to say "archived" instead of
// "not found"; it still never offers stock actions for one).
router.get('/barcode/:barcode', async (req, res) => {
  const code = normalizeBarcode(req.params.barcode);
  if (!code) return fail(res, 'Product not found', 404);
  const includeArchived = req.query.include_archived === 'true';
  try {
    const product = await withTenant(req.user.tenant_schema, async (client) => {
      const activeOnly = includeArchived ? '' : 'and is_active = true';
      let { rows } = await client.query(
        `select * from products where barcode = any($1) ${activeOnly}
         order by is_active desc, (barcode = $2) desc, created_at desc limit 1`,
        [barcodeVariants(code), code]
      );
      if (!rows[0]) {
        ({ rows } = await client.query(
          `select * from products where lower(sku) = lower($1) ${activeOnly}
           order by is_active desc, created_at desc limit 1`,
          [code]
        ));
      }
      if (!rows[0]) return null;
      const [enriched] = await attachRelations(client, rows, stockScope(req));
      return enriched;
    });
    if (!product) return fail(res, 'Product not found', 404);
    return ok(res, product);
  } catch (err) {
    return fail(res, 'Product not found', 404);
  }
});

// GET /products/:id
router.get('/:id', async (req, res) => {
  try {
    const product = await withTenant(req.user.tenant_schema, async (client) => {
      const { rows } = await client.query('select * from products where id = $1', [req.params.id]);
      if (!rows[0]) return null;
      const [enriched] = await attachRelations(client, rows, stockScope(req));
      return enriched;
    });
    if (!product) return fail(res, 'Product not found', 404);
    return ok(res, product);
  } catch (err) {
    return fail(res, err, 404);
  }
});

// GET /products/:id/racks — product → warehouse → location → rack → bin
// hierarchy: every rack (any warehouse this caller can see) currently
// holding this product, with the location's own available/reserved/damaged
// quantities for context, plus this product's bin-level breakdown (if any)
// nested under each rack. A manager/staff member only sees their own
// warehouse's racks.
router.get('/:id/racks', async (req, res) => {
  try {
    const scopeLoc = scopeLocationId(req);
    const result = await withTenant(req.user.tenant_schema, async (client) => {
      const { rows: productRows } = await client.query('select id, name, sku from products where id = $1', [req.params.id]);
      if (!productRows[0]) return null;

      const params = [req.params.id];
      let where = 'where rs.product_id = $1';
      if (scopeLoc) { params.push(scopeLoc); where += ` and l.id = $${params.length}`; }

      const { rows } = await client.query(
        `select rs.rack_id, rs.quantity as rack_quantity, rs.updated_at,
                r.code as rack_code, r.name as rack_name, r.capacity as rack_capacity, r.is_active as rack_is_active,
                l.id as location_id, l.name as location_name, l.cluster_id,
                cl.name as cluster_name,
                s.quantity as location_quantity, s.reserved_quantity, s.damaged_quantity, s.in_transit_quantity
         from rack_stock rs
         join racks r on r.id = rs.rack_id
         join locations l on l.id = r.location_id
         left join clusters cl on cl.id = l.cluster_id
         left join stock s on s.product_id = rs.product_id and s.location_id = l.id
         ${where}
         order by l.name asc, r.code asc, r.id asc`,
        params
      );

      const rackIds = rows.map((r) => r.rack_id);
      let binsByRack = {};
      if (rackIds.length > 0) {
        const { rows: binRows } = await client.query(
          `select b.rack_id, b.id as bin_id, b.code as bin_code, b.name as bin_name,
                  b.capacity as bin_capacity, b.is_active as bin_is_active,
                  bs.quantity as bin_quantity, bs.updated_at
           from bin_stock bs
           join bins b on b.id = bs.bin_id
           where bs.product_id = $1 and b.rack_id = any($2)
           order by b.code asc`,
          [req.params.id, rackIds]
        );
        for (const b of binRows) {
          (binsByRack[b.rack_id] ||= []).push(b);
        }
      }

      const racks = rows.map((r) => ({ ...r, bins: binsByRack[r.rack_id] || [] }));

      return { product: productRows[0], racks };
    });
    if (!result) return fail(res, 'Product not found', 404);
    return ok(res, result);
  } catch (err) {
    return fail(res, err, err.status || 400);
  }
});

// POST /products — with optional image upload
router.post('/', requireMinRole('staff'), upload.single('image'), async (req, res) => {
  const { name, sku, barcode, category_id, description, unit, low_stock_threshold } = req.body;
  if (!name || !sku) return fail(res, 'name and sku are required');
  const threshold = parseThreshold(low_stock_threshold);
  if (threshold.error) return fail(res, threshold.error);

  let image_url = null;
  if (req.file) {
    const ext = req.file.mimetype === 'image/jpeg' ? 'jpg' : req.file.mimetype.split('/')[1];
    const fileName = `${req.user.tenant_schema}/products/${sku}-${Date.now()}.${ext}`;
    const { data: uploadData, error: uploadError } = await supabase.storage
      .from('product-images')
      .upload(fileName, req.file.buffer, { contentType: req.file.mimetype, upsert: true });
    if (uploadError) return fail(res, `Image upload failed: ${uploadError.message}`);
    const { data: urlData } = supabase.storage.from('product-images').getPublicUrl(uploadData.path);
    image_url = urlData.publicUrl;
  }

  try {
    const product = await withTenant(req.user.tenant_schema, req.user.id, async (client) => {
      await assertActiveCategory(client, category_id || null);
      const { rows } = await client.query(
        `insert into products (name, sku, barcode, category_id, description, unit, low_stock_threshold, image_url)
         values ($1,$2,$3,$4,$5,$6,$7,$8) returning *`,
        [name, sku, barcode || null, category_id || null, description || null, unit || 'pcs', threshold.value ?? 10, image_url]
      );
      const [enriched] = await attachRelations(client, rows, stockScope(req));
      return enriched;
    });
    return ok(res, product, 201);
  } catch (err) {
    if (err.code === '23505') return fail(res, 'A product with this SKU already exists');
    return fail(res, err);
  }
});

// PUT /products/:id
router.put('/:id', requireMinRole('staff'), upload.single('image'), async (req, res) => {
  const { name, sku, barcode, category_id, description, unit, low_stock_threshold, is_active, image_url } = req.body;
  // Omitted or blank keeps the current threshold; 0 is a real value.
  const threshold = parseThreshold(low_stock_threshold);
  if (threshold.error) return fail(res, threshold.error);

  let newImageUrl;
  if (req.file) {
    const ext2 = req.file.mimetype === 'image/jpeg' ? 'jpg' : req.file.mimetype.split('/')[1];
    const fileName = `${req.user.tenant_schema}/products/${sku || req.params.id}-${Date.now()}.${ext2}`;
    const { data: uploadData, error: uploadError } = await supabase.storage
      .from('product-images')
      .upload(fileName, req.file.buffer, { contentType: req.file.mimetype, upsert: true });
    if (!uploadError) {
      const { data: urlData } = supabase.storage.from('product-images').getPublicUrl(uploadData.path);
      newImageUrl = urlData.publicUrl;
    }
  } else if (image_url !== undefined) {
    newImageUrl = image_url; // client sent back the existing image URL — preserve it
  }

  // barcode / category_id / description are user-clearable. Distinguish
  // "field not sent" (keep current) from "field sent empty" (clear to null):
  // a present-but-empty value must null the column, which coalesce could not do.
  const setBarcode = barcode !== undefined;
  const setCategory = category_id !== undefined;
  const setDescription = description !== undefined;
  const cleanBarcode = setBarcode ? (String(barcode).trim() || null) : null;
  const cleanCategory = setCategory ? (String(category_id).trim() || null) : null;
  const cleanDescription = setDescription ? (String(description).trim() || null) : null;

  try {
    const product = await withTenant(req.user.tenant_schema, req.user.id, async (client) => {
      if (cleanCategory) await assertActiveCategory(client, cleanCategory);
      const { rows } = await client.query(
        `update products set
           name = coalesce($2, name),
           sku = coalesce($3, sku),
           barcode = case when $4::boolean then $5 else barcode end,
           category_id = case when $6::boolean then $7 else category_id end,
           description = case when $8::boolean then $9 else description end,
           unit = coalesce($10, unit),
           low_stock_threshold = coalesce($11, low_stock_threshold),
           is_active = coalesce($12, is_active),
           image_url = coalesce($13, image_url)
         where id = $1 returning *`,
        [
          req.params.id,
          name ?? null,
          sku ?? null,
          setBarcode, cleanBarcode,
          setCategory, cleanCategory,
          setDescription, cleanDescription,
          unit ?? null,
          threshold.value,
          is_active === undefined ? null : (is_active === true || is_active === 'true'),
          newImageUrl ?? null,
        ]
      );
      if (!rows[0]) return null;
      const [enriched] = await attachRelations(client, rows, stockScope(req));
      return enriched;
    });
    if (!product) return fail(res, 'Product not found', 404);
    return ok(res, product);
  } catch (err) {
    return fail(res, err);
  }
});

// DELETE /products/:id — admin only (soft delete / archive)
router.delete('/:id', requireRole('admin'), async (req, res) => {
  try {
    const archived = await withTenant(req.user.tenant_schema, req.user.id, async (client) => {
      const { rowCount } = await client.query('update products set is_active = false where id = $1', [req.params.id]);
      return rowCount;
    });
    if (!archived) return fail(res, 'Product not found', 404);
    return ok(res, { archived: true });
  } catch (err) {
    return fail(res, err);
  }
});

module.exports = router;
