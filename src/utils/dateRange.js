'use strict';

// Shared date-range handling for list/report filters that take `from_date` /
// `to_date` plus the client's `tz` offset (minutes EAST of UTC, e.g. IST = 330 —
// exactly what Dart's `DateTime.now().timeZoneOffset.inMinutes` produces, and the
// same `tz` param the dashboard/analytics charts already send to
// /reports/stock-movement and /reports/product/:id, where it's used by
// reports.js's toLocalDate() to bucket rows into the user's local days).
//
// Both bounds are interpreted as calendar days in the user's timezone:
//   from_date -> start of that local day (inclusive)
//   to_date   -> start of the local day AFTER it (exclusive), so the whole end
//                day is always included.
// Only the leading YYYY-MM-DD of each value is used, so callers that send a full
// ISO timestamp ("2026-11-17T23:59:59", "2026-11-10T14:03:22.123") behave the
// same as ones sending a bare date. Without `tz`, the offset is 0 (UTC days) —
// the pre-existing behaviour for bare dates.

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})/;
const MAX_TZ_MINUTES = 14 * 60;

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

// Returns the offset in minutes (integer), or 0 when absent. Throws 400 on junk.
function parseTzOffset(tz) {
  if (tz === undefined || tz === null || tz === '') return 0;
  const n = Number(tz);
  if (!Number.isFinite(n) || Math.abs(n) > MAX_TZ_MINUTES) {
    throw badRequest('Invalid tz offset (minutes east of UTC, between -840 and 840)');
  }
  return Math.trunc(n);
}

// UTC instant (ms) at which local calendar day `value` (+ dayShift days) starts.
function localDayStartMs(value, tzMinutes, dayShift, name) {
  const m = DAY_RE.exec(String(value));
  if (!m) throw badRequest(`Invalid ${name} (expected YYYY-MM-DD)`);
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const d = Number(m[3]);
  const utc = Date.UTC(y, mo, d);
  const check = new Date(utc);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo || check.getUTCDate() !== d) {
    throw badRequest(`Invalid ${name} (expected YYYY-MM-DD)`);
  }
  return Date.UTC(y, mo, d + dayShift) - tzMinutes * 60000;
}

// Returns { fromIso, toExclusiveIso } (either may be null when not supplied).
// Use as: created_at >= fromIso and created_at < toExclusiveIso.
function resolveDateBounds({ from_date, to_date, tz } = {}) {
  const offset = parseTzOffset(tz);
  const fromIso = from_date ? new Date(localDayStartMs(from_date, offset, 0, 'from_date')).toISOString() : null;
  const toExclusiveIso = to_date ? new Date(localDayStartMs(to_date, offset, 1, 'to_date')).toISOString() : null;
  return { fromIso, toExclusiveIso };
}

module.exports = { parseTzOffset, resolveDateBounds };
