'use strict';
// Cursor (keyset) pagination for every large-list endpoint.
//
// A list is described by:
//   baseSql / params — the endpoint's own SELECT (may start with WITH) with ALL
//                      of its filters, search and tenant/warehouse scope
//                      already applied. It must output every sort column.
//   keys             — the sort, ending in a unique tie-breaker (usually id):
//                      [{ col, dir: 'asc'|'desc', type, nullable? }]
//                      `col` is an OUTPUT column name of baseSql.
//
// The base query is wrapped as a sub-select, so filters are applied BEFORE the
// cursor condition. For simple selects Postgres flattens the wrapper, so the
// cursor seek and ORDER BY still run on the table's (created_at, id) / (name,
// id) indexes — deep pages cost the same as page 1 (no OFFSET scan).
//
// Modes (same response either way):
//   ?cursor=<pagination.next_cursor>  keyset continuation (count not re-run)
//   ?page=N (N > 1, no cursor)        legacy OFFSET, kept for older clients
//   neither                           first page (+ total count)
// Every response carries `pagination: { limit, next_cursor, has_more }` and
// the existing `meta` block (total, page, total_pages, has_next, …).
//
// Ordering rules: the same ORDER BY is used for every page; NULLs always sort
// LAST (in either direction) via an `is null` flag key; mixed directions are
// supported (the row-value fast path is used when all keys share a direction
// and none is nullable). `limit + 1` rows are fetched to decide has_more
// exactly. Cursors are HMAC-signed and bound to the endpoint + sort, so a
// tampered cursor or one from another list/sort is rejected with 400.
const crypto = require('crypto');
const { pageMeta, parseLimit, wantsPagination } = require('./response');

const CAST = {
  timestamptz: 'timestamptz',
  uuid: 'uuid',
  text: 'text',
  numeric: 'numeric',
  date: 'date',
  int: 'int',
  bigint: 'bigint',
};
const COL_RE = /^[a-z_][a-z0-9_]*$/;

function secret() {
  return process.env.CURSOR_SECRET || process.env.JWT_SECRET || 'stocklyte-cursor';
}

function sign(payload) {
  return crypto.createHmac('sha256', secret()).update(payload).digest('base64url').slice(0, 22);
}

function encodeCursor(sortId, values) {
  const payload = Buffer.from(JSON.stringify({ s: sortId, v: values })).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

function decodeCursor(cursor, sortId, keyCount) {
  if (typeof cursor !== 'string' || cursor.length > 2048) return null;
  const dot = cursor.lastIndexOf('.');
  if (dot <= 0) return null;
  const payload = cursor.slice(0, dot);
  const mac = cursor.slice(dot + 1);
  const expected = sign(payload);
  if (mac.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
  try {
    const { s, v } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (s !== sortId || !Array.isArray(v) || v.length !== keyCount) return null;
    if (!v.every((x) => x === null || typeof x === 'string')) return null;
    return v;
  } catch (_) {
    return null;
  }
}

// Text form of a sort value that casts back to the identical value.
// timestamptz: microsecond UTC (a JS Date would lose microseconds and skip rows).
function keyText(k) {
  const c = `b.${k.col}`;
  if (k.type === 'timestamptz') return `to_char(${c} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
  return `${c}::text`;
}

function orderBy(keys) {
  return keys
    .map((k) => {
      const dir = k.dir === 'desc' ? 'desc' : 'asc';
      return k.nullable ? `(b.${k.col} is null) asc, b.${k.col} ${dir}` : `b.${k.col} ${dir}`;
    })
    .join(', ');
}

// WHERE condition selecting rows strictly AFTER `values` in the sort order.
function afterCondition(keys, values, params) {
  const bind = (v, k) => { params.push(v); return `$${params.length}::${CAST[k.type]}`; };
  const fast = keys.every((k) => !k.nullable && k.dir === keys[0].dir);
  if (fast) {
    const op = keys[0].dir === 'desc' ? '<' : '>';
    return `(${keys.map((k) => `b.${k.col}`).join(', ')}) ${op} (${keys.map((k, i) => bind(values[i], k)).join(', ')})`;
  }
  // Lexicographic expansion: OR_i ( eq_0 AND … AND eq_{i-1} AND strict_i ).
  const atoms = [];
  keys.forEach((k, i) => {
    const c = `b.${k.col}`;
    const v = values[i];
    const op = k.dir === 'desc' ? '<' : '>';
    if (k.nullable) {
      // Flag key (is null) asc: false (has a value) before true (NULL).
      atoms.push(v === null
        ? { eq: `${c} is null`, strict: 'false' }
        : { eq: `${c} is not null`, strict: `${c} is null` });
      atoms.push(v === null
        ? { eq: 'true', strict: 'false' }
        : (() => { const p = bind(v, k); return { eq: `${c} = ${p}`, strict: `${c} ${op} ${p}` }; })());
    } else {
      const p = bind(v, k);
      atoms.push({ eq: `${c} = ${p}`, strict: `${c} ${op} ${p}` });
    }
  });
  const ors = atoms.map((a, i) => `(${[...atoms.slice(0, i).map((x) => x.eq), a.strict].join(' and ')})`);
  return `(${ors.join(' or ')})`;
}

// afterCondition() plus a redundant bound on the leading key (k0 >= v for asc,
// <= v for desc). It never changes the result, but it is a plain column
// predicate the planner can push into an index — essential when the sort
// spans joined tables (e.g. current-stock: product name, warehouse name, id),
// where the row/OR comparison alone is only a join filter and Postgres would
// otherwise join and sort every row (measured 736 ms -> 0.6 ms at 1.5 lakh rows).
function seekCondition(keys, values, params) {
  const cond = afterCondition(keys, values, params);
  const k0 = keys[0];
  if (keys.length < 2 || k0.nullable || values[0] === null) return cond;
  params.push(values[0]);
  return `b.${k0.col} ${k0.dir === 'desc' ? '<=' : '>='} $${params.length}::${CAST[k0.type]} and ${cond}`;
}

function validateKeys(keys) {
  if (!Array.isArray(keys) || keys.length === 0) throw new Error('keyset: keys required');
  for (const k of keys) {
    if (!COL_RE.test(k.col) || !CAST[k.type]) throw new Error(`keyset: bad key ${JSON.stringify(k)}`);
  }
}

/**
 * @returns {Promise<{ rows: object[], meta: object, pagination: object, firstPage: boolean }>}
 */
async function keysetPage(client, {
  baseSql, params = [], keys, sortId, query = {}, sizes,
  countSql = null, countParams = null, count = true,
  // Optional async () => number: lets a caller derive the total from an
  // aggregate it needs anyway (one pass instead of a separate count(*)).
  countWith = null,
}) {
  validateKeys(keys);
  const limit = parseLimit(query.limit, sizes);
  let page = parseInt(query.page, 10);
  if (!Number.isFinite(page) || page < 1) page = 1;
  // Legacy ?page=N (N > 1) without a cursor is OFFSET paging, kept only so
  // older app builds keep working. Set PAGINATION_ALLOW_OFFSET=false to
  // retire it once every client follows next_cursor.
  if (page > 1 && (query.cursor === undefined || query.cursor === '') && process.env.PAGINATION_ALLOW_OFFSET === 'false') {
    throw Object.assign(new Error('Page-number paging is disabled — follow pagination.next_cursor'), { status: 400 });
  }
  const offset = (page - 1) * limit;
  let values = null;
  if (query.cursor !== undefined && query.cursor !== '') {
    values = decodeCursor(String(query.cursor), sortId, keys.length);
    if (!values) throw Object.assign(new Error('Invalid or expired cursor — reload the list'), { status: 400 });
  }
  const firstPage = !values && page === 1;

  let total = null;
  if (!values && count && countWith) {
    total = await countWith();
  } else if (!values && count) {
    const { rows: c } = countSql
      ? await client.query(countSql, countParams || params)
      : await client.query(`select count(*)::int as count from (${baseSql}) c`, params);
    total = c[0].count;
  }

  const p = [...params];
  const where = values ? `where ${seekCondition(keys, values, p)}` : '';
  p.push(limit + 1);
  let tail = `limit $${p.length}`;
  if (!values && offset > 0) { p.push(offset); tail += ` offset $${p.length}`; }
  const keyCols = keys.map((k, i) => `${keyText(k)} as __kv${i}`).join(', ');

  const { rows: fetched } = await client.query(
    `select b.*, ${keyCols} from (${baseSql}) b ${where} order by ${orderBy(keys)} ${tail}`,
    p
  );

  const hasMore = fetched.length > limit;
  const pageRows = hasMore ? fetched.slice(0, limit) : fetched;
  const last = pageRows[pageRows.length - 1];
  const nextCursor = hasMore && last ? encodeCursor(sortId, keys.map((_, i) => last[`__kv${i}`])) : null;
  // Strip helper columns (__kv*, and any __sort_* the endpoint added).
  const rows = pageRows.map((r) => {
    const out = {};
    for (const [k, v] of Object.entries(r)) if (!k.startsWith('__')) out[k] = v;
    return out;
  });

  const meta = values || total === null
    ? { total, page, limit, pages: null, total_pages: null, has_next: hasMore, has_previous: !firstPage, next_cursor: nextCursor }
    : { ...pageMeta(total, page, limit), has_next: hasMore, next_cursor: nextCursor };
  return { rows, meta, pagination: { limit, next_cursor: nextCursor, has_more: hasMore }, firstPage };
}

// Standard JSON envelope for a keysetPage() result (plus optional meta extras).
const sendKeyset = (res, { rows, meta, pagination }, extraMeta = {}, map = (r) => r) =>
  res.status(200).json({ success: true, data: map(rows), meta: { ...meta, ...extraMeta }, pagination });

const stripHelperCols = (rows) => rows.map((r) => {
  const out = {};
  for (const [k, v] of Object.entries(r)) if (!k.startsWith('__')) out[k] = v;
  return out;
});

// For lists that historically returned their WHOLE result (config / dropdown
// data: categories, locations, clusters, routing rules, companies, …):
// without ?limit / ?cursor / ?page the full list comes back exactly as before
// (same order — older app builds depend on it); with any of them the request
// goes through keysetPage() like every other list.
async function listOrKeyset(client, query, opts) {
  if (!wantsPagination(query)) {
    const { rows } = await client.query(
      `select b.* from (${opts.baseSql}) b order by ${orderBy(opts.keys)}`,
      opts.params || []
    );
    return { rows: stripHelperCols(rows), legacy: true };
  }
  return keysetPage(client, { ...opts, query });
}

// Legacy shape `{ success, data }` or the standard paginated envelope.
const sendListOrKeyset = (res, result, map = (r) => r) =>
  result.legacy
    ? res.status(200).json({ success: true, data: map(result.rows) })
    : sendKeyset(res, result, {}, map);

module.exports = { keysetPage, sendKeyset, listOrKeyset, sendListOrKeyset, encodeCursor, decodeCursor, afterCondition, seekCondition, orderBy };
