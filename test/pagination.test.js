'use strict';
// Unit tests for the pagination helpers (no database needed).
// Run with: node --test test/pagination.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  pageParams, pageMeta, parseLimit, wantsPagination, likePattern, PAGE_SIZES,
} = require('../src/utils/response');
const { encodeCursor, decodeCursor, afterCondition, seekCondition, orderBy } = require('../src/utils/keyset');

test('pageParams clamps junk, negatives and oversize limits (default 50)', () => {
  assert.deepEqual(pageParams(undefined, undefined, PAGE_SIZES.default), { page: 1, limit: 50, offset: 0 });
  assert.deepEqual(pageParams('3', '50'), { page: 3, limit: 50, offset: 100 });
  assert.deepEqual(pageParams('-4', '0'), { page: 1, limit: 20, offset: 0 });
  assert.deepEqual(pageParams('abc', 'xyz', PAGE_SIZES.reports), { page: 1, limit: 50, offset: 0 });
  assert.equal(pageParams('1', '100000').limit, 200);
  assert.equal(pageParams('1', '100000', PAGE_SIZES.reports).limit, 200);
  for (const k of Object.keys(PAGE_SIZES)) assert.equal(PAGE_SIZES[k].def, 50, `${k} default`);
});

test('parseLimit: default 50, min 1, max 200, junk -> 400', () => {
  assert.equal(parseLimit(undefined), 50);
  assert.equal(parseLimit(''), 50);
  assert.equal(parseLimit('1'), 1);
  assert.equal(parseLimit('200'), 200);
  assert.equal(parseLimit('201'), 200, 'capped at the maximum');
  assert.equal(parseLimit('100000', PAGE_SIZES.reports), 200, 'reports max is 200 too');
  for (const bad of ['0', '-1', 'abc', '1.5', '1e3', ' ']) {
    assert.throws(() => parseLimit(bad), (e) => e.status === 400, `limit=${JSON.stringify(bad)}`);
  }
});

test('pageMeta: standard fields plus legacy `pages`', () => {
  assert.deepEqual(pageMeta(101, 1, 50), {
    total: 101, page: 1, limit: 50, pages: 3, total_pages: 3, has_next: true, has_previous: false,
  });
  const last = pageMeta(101, 3, 50);
  assert.equal(last.has_next, false);
  assert.equal(last.has_previous, true);
  const empty = pageMeta(0, 1, 50);
  assert.equal(empty.total_pages, 0);
  assert.equal(empty.has_next, false);
  assert.equal(pageMeta(10, 1, 5, { next_cursor: 'x' }).next_cursor, 'x');
});

test('wantsPagination only when page or limit is sent', () => {
  assert.equal(wantsPagination({}), false);
  assert.equal(wantsPagination({ search: 'a' }), false);
  assert.equal(wantsPagination({ page: '1' }), true);
  assert.equal(wantsPagination({ limit: '10' }), true);
  assert.equal(wantsPagination({ cursor: 'x' }), true);
});

test('cursor: signed, bound to its list/sort, rejects tampering', () => {
  const v = ['2026-11-25T10:20:30.123456Z', '0b8a3a8e-8a4c-4c1e-9d55-6f0f3d1f2a10'];
  const c = encodeCursor('transactions', v);
  assert.deepEqual(decodeCursor(c, 'transactions', 2), v);
  assert.equal(decodeCursor(c, 'audit', 2), null, 'cursor from another list');
  assert.equal(decodeCursor(c, 'transactions', 3), null, 'wrong key count');
  const [payload, mac] = c.split('.');
  const forged = Buffer.from(JSON.stringify({ s: 'transactions', v: ['2099-01-01T00:00:00.000000Z', v[1]] })).toString('base64url');
  assert.equal(decodeCursor(`${forged}.${mac}`, 'transactions', 2), null, 'tampered payload');
  assert.equal(decodeCursor(payload, 'transactions', 2), null, 'missing signature');
  assert.equal(decodeCursor('garbage', 'transactions', 2), null);
  assert.deepEqual(decodeCursor(encodeCursor('p', [null, 'x']), 'p', 2), [null, 'x'], 'NULL sort values survive');
});

test('afterCondition: row-value fast path, expansion for mixed directions and NULLs', () => {
  const p = [];
  const fast = afterCondition(
    [{ col: 'created_at', dir: 'desc', type: 'timestamptz' }, { col: 'id', dir: 'desc', type: 'uuid' }], ['t', 'i'], p);
  assert.equal(fast, '(b.created_at, b.id) < ($1::timestamptz, $2::uuid)');
  assert.deepEqual(p, ['t', 'i']);

  const p2 = ['existing'];
  const mixed = afterCondition(
    [{ col: 'name', dir: 'desc', type: 'text' }, { col: 'id', dir: 'asc', type: 'uuid' }], ['n', 'i'], p2);
  assert.equal(mixed, '((b.name < $2::text) or (b.name = $2::text and b.id > $3::uuid))');

  const nullable = [{ col: 'sku', dir: 'asc', type: 'text', nullable: true }, { col: 'id', dir: 'asc', type: 'uuid' }];
  assert.equal(orderBy(nullable), '(b.sku is null) asc, b.sku asc, b.id asc');
  const afterValue = afterCondition(nullable, ['S1', 'i'], []);
  assert.match(afterValue, /\(b\.sku is null\)/, 'rows with NULL sku come after any value');
  const afterNull = afterCondition(nullable, [null, 'i'], []);
  assert.equal(afterNull, '((false) or (b.sku is null and false) or (b.sku is null and true and b.id > $1::uuid))');

  // Seek bound on the leading key (index-pushable); skipped for nullable / NULL.
  const sp = [];
  assert.equal(seekCondition([{ col: 'name', dir: 'asc', type: 'text' }, { col: 'id', dir: 'asc', type: 'uuid' }], ['n', 'i'], sp),
    'b.name >= $3::text and (b.name, b.id) > ($1::text, $2::uuid)');
  assert.deepEqual(sp, ['n', 'i', 'n']);
  assert.equal(seekCondition(nullable, [null, 'i'], []), afterNull);
});

test('likePattern escapes wildcards', () => {
  assert.equal(likePattern('50%_off\\'), '%50\\%\\_off\\\\%');
});
