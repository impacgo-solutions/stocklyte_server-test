'use strict';

const ok = (res, data, statusCode = 200) =>
  res.status(statusCode).json({ success: true, data });

// ── Postgres error -> client-safe message ────────────────────────────────────
// Raw driver messages ("insert or update on table "x" violates foreign key
// constraint "x_y_fkey"") leak schema internals and read badly. fail() accepts
// either a message string or the caught Error itself; both go through the
// mapper below. Business-rule exceptions raised by our plpgsql functions
// (RAISE ... with or without ERRCODE) carry no constraint/table metadata and
// keep their own, already user-facing, message.

const humanize = (s) => String(s || '').replace(/_/g, ' ').trim();
const singular = (s) => humanize(s).replace(/ies$/, 'y').replace(/s$/, '');

// "transfers_source_location_id_fkey" on table "transfers" -> "source location"
function fkThing(constraint, table, detail) {
  if (constraint) {
    let c = constraint.replace(/_fkey$/, '');
    if (table && c.startsWith(`${table}_`)) c = c.slice(table.length + 1);
    c = c.replace(/_id$/, '');
    if (c) return humanize(c);
  }
  const m = /is not present in table "([^"]+)"/.exec(detail || '');
  return m ? singular(m[1]) : 'record';
}

function uniqueWhat(detail) {
  const m = /^Key \((.+?)\)=/.exec(detail || '');
  if (!m) return 'these values';
  const cols = m[1].replace(/\b\w+\((\w+)\)/g, '$1').split(',').map((c) => humanize(c.trim().replace(/_id$/, '')));
  return `this ${cols.join(' and ')}`;
}

// Returns { message, status } for a pg error / Error, or null when the
// error is not a database error we know how to classify.
function mapDbError(err) {
  const code = err && err.code;
  if (typeof code !== 'string' || !/^[0-9A-Z]{5}$/.test(code)) return null;
  // Raised by our own SQL functions: no constraint metadata, message is meant for users.
  const fromConstraint = Boolean(err.constraint || err.column || (err.table && code.startsWith('23')));

  switch (code) {
    case 'P0001':
      return { message: err.message, status: null };
    case '23503':
      if (!fromConstraint) return { message: err.message, status: null };
      if (/is still referenced from table "([^"]+)"/.test(err.detail || '')) {
        const by = /is still referenced from table "([^"]+)"/.exec(err.detail)[1];
        return { message: `This ${singular(err.table) || 'record'} is still referenced by ${humanize(by)} and cannot be deleted or changed`, status: 409 };
      }
      return { message: `Referenced ${fkThing(err.constraint, err.table, err.detail)} not found`, status: 400 };
    case '23505':
      if (!fromConstraint) return { message: err.message, status: 409 };
      return { message: `A record with ${uniqueWhat(err.detail)} already exists`, status: 409 };
    case '23514':
      if (!fromConstraint) return { message: err.message, status: null };
      return { message: `Invalid value for ${singular(err.table) || 'this record'}: it violates a data integrity rule`, status: 400 };
    case '23502':
      return { message: `${humanize(err.column) || 'A required field'} is required`, status: 400 };
    case '22P02':
      return { message: /uuid/i.test(err.message) ? 'Invalid id format' : 'Invalid input format', status: 400 };
    case '22003':
      return { message: 'Number out of range', status: 400 };
    case '22001':
      return { message: 'Value is too long', status: 400 };
    case '22007':
    case '22008':
      return { message: 'Invalid date/time value', status: 400 };
    case '40001':
    case '40P01':
      return { message: 'The record was changed by a concurrent request — please retry', status: 409 };
    default:
      // Anything else from Postgres (missing relation, syntax, connection...) is our bug,
      // not the client's: never echo it.
      if (err.severity || code.startsWith('42') || code.startsWith('XX') || code.startsWith('08')) {
        console.error('[db error]', code, err.message);
        return { message: 'Internal server error', status: 500 };
      }
      return null;
  }
}

// Same classification for message strings (callers that still pass err.message).
const RAW_PG_PATTERNS = [
  [/^insert or update on table "([^"]+)" violates foreign key constraint "([^"]+)"/,
    (m) => ({ message: `Referenced ${fkThing(m[2], m[1])} not found`, status: 400 })],
  [/^update or delete on table "([^"]+)" violates foreign key constraint "[^"]+" on table "([^"]+)"/,
    (m) => ({ message: `This ${singular(m[1])} is still referenced by ${humanize(m[2])} and cannot be deleted or changed`, status: 409 })],
  [/^duplicate key value violates unique constraint/, () => ({ message: 'A record with these values already exists', status: 409 })],
  [/^new row for relation "([^"]+)" violates check constraint/,
    (m) => ({ message: `Invalid value for ${singular(m[1])}: it violates a data integrity rule`, status: 400 })],
  [/^null value in column "([^"]+)".* violates not-null constraint/, (m) => ({ message: `${humanize(m[1])} is required`, status: 400 })],
  [/^invalid input syntax for type uuid/, () => ({ message: 'Invalid id format', status: 400 })],
  [/^invalid input syntax for type/, () => ({ message: 'Invalid input format', status: 400 })],
  [/^(relation|column|function) .* does not exist|^syntax error at or near/, () => ({ message: 'Internal server error', status: 500 })],
];

function mapMessage(message) {
  if (typeof message !== 'string') return null;
  for (const [re, fn] of RAW_PG_PATTERNS) {
    const m = re.exec(message);
    if (m) return fn(m);
  }
  return null;
}

// fail(res, 'Some message', 400) — or fail(res, err, 400) with a caught error:
// err.status (set by our own throws) wins, then the pg mapping, then statusCode.
const fail = (res, messageOrErr, statusCode = 400) => {
  let message = messageOrErr;
  let status = statusCode;
  if (messageOrErr instanceof Error || (messageOrErr && typeof messageOrErr === 'object')) {
    const err = messageOrErr;
    if (err.status) {
      message = err.message;
      status = err.status;
    } else {
      const mapped = mapDbError(err) || mapMessage(err.message);
      message = mapped ? mapped.message : err.message;
      if (mapped && mapped.status) status = mapped.status;
    }
  } else {
    const mapped = mapMessage(messageOrErr);
    if (mapped) {
      if (mapped.status === 500) console.error('[db error]', messageOrErr);
      message = mapped.message;
      status = mapped.status;
    }
  }
  return res.status(status).json({ success: false, error: message || 'Request failed' });
};

// Pagination metadata shared by every paginated list endpoint.
// `pages` is the original field name and is kept for older app builds;
// `total_pages` / `has_next` / `has_previous` are the standard names.
// `extra` lets keyset (cursor) endpoints add `next_cursor`.
const pageMeta = (total, page, limit, extra = {}) => {
  const t = Number(total) || 0;
  const p = Number(page) || 1;
  const l = Number(limit) || 1;
  const totalPages = Math.ceil(t / l);
  return {
    total: t,
    page: p,
    limit: l,
    pages: totalPages,
    total_pages: totalPages,
    has_next: p < totalPages,
    has_previous: p > 1,
    ...extra,
  };
};


// admin_users/super_admins rows are frequently spread verbatim (`select *`,
// `returning *`) straight into a response — this strips the bcrypt hash
// before it goes out. `undefined` (not delete/null) so JSON.stringify omits
// the key entirely rather than sending `"password_hash": null`.
const stripSensitive = (row) => (row ? { ...row, password_hash: undefined } : row);
const stripSensitiveList = (rows) => (Array.isArray(rows) ? rows.map(stripSensitive) : rows);

// Clamps client-supplied pagination so a request can never ask for an unbounded
// page (DoS / OOM) or a negative offset (Postgres error). Junk values fall back
// to defaults. Returns numbers ready for both the SQL query and the envelope.
const pageParams = (page, limit, { def = 20, max = 200 } = {}) => {
  let l = parseInt(limit, 10);
  if (!Number.isFinite(l) || l < 1) l = def;
  if (l > max) l = max;
  let p = parseInt(page, 10);
  if (!Number.isFinite(p) || p < 1) p = 1;
  return { page: p, limit: l, offset: (p - 1) * l };
};

// Default / maximum page sizes per kind of list. Defaults are what an endpoint
// uses when the client sends no `limit`; the max is the hard ceiling no client
// can exceed (prevents excessive data loading).
// Standard page size for every list endpoint: default 50, min 1, max 200.
// (Kept as named groups so a module can be tuned later without touching
// call sites.)
const PAGE_SIZES = {
  default:      { def: 50, max: 200 },
  employees:    { def: 50, max: 200 },
  transactions: { def: 50, max: 200 },
  reports:      { def: 50, max: 200 },
  dropdown:     { def: 50, max: 200 },
  hierarchy:    { def: 50, max: 200 },
};

// Strict `limit` validation for list endpoints: absent -> default; a whole
// number >= 1 -> used, capped at the maximum; anything else (0, negative,
// decimal, text) -> 400.
function parseLimit(raw, { def = 50, max = 200 } = {}) {
  if (raw === undefined || raw === null || raw === '') return def;
  const s = String(raw).trim();
  if (!/^\d+$/.test(s) || Number(s) < 1) {
    throw Object.assign(new Error(`limit must be a whole number between 1 and ${max}`), { status: 400 });
  }
  return Math.min(Number(s), max);
}

// Endpoints that historically returned their FULL list stay backward
// compatible: they only paginate when the client opts in by sending `page`
// or `limit`. Older app builds that send neither keep getting the plain array.
const wantsPagination = (query) =>
  Boolean(query) && (query.page !== undefined || query.limit !== undefined || query.cursor !== undefined);

// Cursor (keyset) pagination lives in ./keyset.js.

// Escapes LIKE/ILIKE wildcards in user search text.
const likePattern = (s) => `%${String(s).replace(/[\\%_]/g, '\\$&')}%`;

module.exports = {
  ok, fail, mapDbError, pageMeta, pageParams, parseLimit, PAGE_SIZES, wantsPagination,
  likePattern, stripSensitive, stripSensitiveList,
};
