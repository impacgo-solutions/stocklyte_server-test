'use strict';
// Run with: node --test test/dateRange.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseTzOffset, resolveDateBounds } = require('../src/utils/dateRange');

test('no tz -> UTC calendar days, to_date inclusive (exclusive next-day bound)', () => {
  const r = resolveDateBounds({ from_date: '2026-11-01', to_date: '2026-11-17' });
  assert.equal(r.fromIso, '2026-11-01T00:00:00.000Z');
  assert.equal(r.toExclusiveIso, '2026-11-18T00:00:00.000Z');
});

test('IST (+330) shifts both bounds back 5h30', () => {
  const r = resolveDateBounds({ from_date: '2026-11-17', to_date: '2026-11-17', tz: '330' });
  assert.equal(r.fromIso, '2026-11-16T18:30:00.000Z');
  assert.equal(r.toExclusiveIso, '2026-11-17T18:30:00.000Z');
});

test('negative offsets (US) shift forward', () => {
  const r = resolveDateBounds({ from_date: '2026-03-01', tz: -480 });
  assert.equal(r.fromIso, '2026-03-01T08:00:00.000Z');
  assert.equal(r.toExclusiveIso, null);
});

test('only the leading YYYY-MM-DD of a timestamp is used', () => {
  const r = resolveDateBounds({ to_date: '2026-11-17T23:59:59', tz: 0 });
  assert.equal(r.toExclusiveIso, '2026-11-18T00:00:00.000Z');
});

test('month/year rollover of the exclusive bound', () => {
  assert.equal(resolveDateBounds({ to_date: '2026-12-31' }).toExclusiveIso, '2027-01-01T00:00:00.000Z');
  assert.equal(resolveDateBounds({ to_date: '2028-02-28' }).toExclusiveIso, '2028-02-29T00:00:00.000Z');
});

test('invalid input -> 400 errors', () => {
  assert.throws(() => resolveDateBounds({ from_date: 'yesterday' }), (e) => e.status === 400);
  assert.throws(() => resolveDateBounds({ from_date: '2026-02-30' }), (e) => e.status === 400);
  assert.throws(() => parseTzOffset('abc'), (e) => e.status === 400);
  assert.throws(() => parseTzOffset('900'), (e) => e.status === 400);
});

test('parseTzOffset defaults and truncation', () => {
  assert.equal(parseTzOffset(undefined), 0);
  assert.equal(parseTzOffset(''), 0);
  assert.equal(parseTzOffset('330.9'), 330);
  assert.equal(parseTzOffset(-840), -840);
});
