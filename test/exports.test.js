'use strict';
// Unit tests for background-export building blocks (no database).
// Run: node --test test/exports.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ExcelJS = require('exceljs');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stocklyte-export-test-'));
process.env.EXPORT_STORAGE_DIR = dir;
const { createWriter, neutralize } = require('../src/exports/writers');
const { validateFilters, DEFINITIONS } = require('../src/exports/definitions');
const storage = require('../src/exports/storage');

const cols = [
  { header: 'Name', key: 'name', type: 'string' },
  { header: 'Qty', key: 'qty', type: 'number' },
  { header: 'When', key: 'when', type: 'date' },
];

test('CSV: UTF-8 BOM, quoting of commas / quotes / newlines, ISO dates, numbers kept', async () => {
  const f = path.join(dir, 'a.csv');
  const w = createWriter('csv', f, cols);
  await w.write({ name: 'Rice, 5kg "Premium"\nline2', qty: 12.5, when: new Date('2026-11-25T10:00:00Z') });
  await w.write({ name: 'Dal', qty: '3', when: null });
  await w.finish();
  const buf = fs.readFileSync(f);
  assert.deepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'BOM');
  const text = buf.toString('utf8').slice(1);
  assert.match(text, /^Name,Qty,When\r?\n/);
  assert.ok(text.includes('"Rice, 5kg ""Premium""\nline2",12.5,2026-11-25T10:00:00.000Z'));
  assert.ok(text.includes('Dal,3,'));
});

test('CSV formula injection: risky text is neutralized, numbers are not', async () => {
  for (const v of ['=SUM(A1)', '+1+2', '-cmd', '@x', '\tx', '\rx']) assert.equal(neutralize(v), `'${v}`);
  assert.equal(neutralize('Rice'), 'Rice');
  const f = path.join(dir, 'b.csv');
  const w = createWriter('csv', f, cols);
  await w.write({ name: '=HYPERLINK("http://evil")', qty: -5, when: null });
  await w.finish();
  const text = fs.readFileSync(f, 'utf8');
  assert.ok(text.includes(`"'=HYPERLINK(""http://evil"")",-5,`), 'text prefixed, negative number intact');
});

test('XLSX: real workbook with typed cells, header row, and a new sheet past the row limit', async () => {
  const f = path.join(dir, 'c.xlsx');
  const writers = require('../src/exports/writers');
  const w = createWriter('xlsx', f, cols, 'Stock activity report');
  // simulate the per-sheet limit with a tiny cap
  const realMax = writers.EXCEL_MAX_ROWS;
  w.rowsInSheet = realMax - 1; // one more row fills the sheet (1,048,576 incl. header); the next starts sheet 2
  await w.write({ name: 'A', qty: 1, when: new Date('2026-01-02T03:04:05Z') });
  await w.write({ name: '=not a formula', qty: 2.25, when: new Date('2026-01-03T00:00:00Z') });
  await w.finish();
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(f);
  assert.equal(wb.worksheets.length, 2, 'split into a second sheet');
  const s2 = wb.worksheets[1];
  assert.equal(s2.name, 'Stock activity report (2)');
  assert.equal(s2.getRow(1).getCell(1).value, 'Name');
  assert.equal(s2.getRow(2).getCell(2).value, 2.25);
  assert.ok(s2.getRow(2).getCell(3).value instanceof Date);
  assert.equal(s2.getRow(2).getCell(1).value, '=not a formula', 'stored as text, not a formula');
});

test('filters: allow-list, formats, enums, date range limit', () => {
  const ok = validateFilters('transactions', { type: 'damage,damage_restore', from_date: '2026-01-01', to_date: '2026-02-01', tz: '330', location_id: '0b8a3a8e-8a4c-4c1e-9d55-6f0f3d1f2a10', empty: '' }, { maxRangeDays: 400 });
  assert.deepEqual(ok, { type: 'damage,damage_restore', from_date: '2026-01-01', to_date: '2026-02-01', tz: '330', location_id: '0b8a3a8e-8a4c-4c1e-9d55-6f0f3d1f2a10' });
  const bad = [
    [{ hack: '1' }, /not supported/],
    [{ location_id: "1' or 1=1" }, /valid id/],
    [{ type: 'in,drop' }, /must be among/],
    [{ from_date: '2026-13-40' }, /date/],
    [{ from_date: '2026-03-01', to_date: '2026-01-01' }, /on or before/],
    [{ from_date: '2020-01-01', to_date: '2026-01-01' }, /limited to 400 days/],
  ];
  for (const [f, re] of bad) assert.throws(() => validateFilters('transactions', f, { maxRangeDays: 400 }), (e) => e.status === 400 && re.test(e.message));
  assert.throws(() => validateFilters('nope', {}, {}), (e) => e.status === 400);
  assert.deepEqual(Object.keys(DEFINITIONS).sort(), ['current_stock', 'predictions', 'product_requests', 'transactions', 'transfers']);
});

test('storage: tenant-scoped unique paths, no escaping the store root', async () => {
  const job = { id: '0b8a3a8e-8a4c-4c1e-9d55-6f0f3d1f2a10', tenant_schema: 'tenant_a', created_at: '2026-11-25T00:00:00Z' };
  const ref = storage.refFor(job, 'csv');
  assert.equal(ref, 'tenant_a/2026-11/0b8a3a8e-8a4c-4c1e-9d55-6f0f3d1f2a10.csv');
  assert.throws(() => storage.absolute('../../etc/passwd'));
  assert.throws(() => storage.refFor({ ...job, tenant_schema: '../x' }, 'csv'));
  const { part } = await storage.prepare(ref);
  fs.writeFileSync(part, 'hello');
  const { size, sha256 } = await storage.finalize(ref);
  assert.equal(size, 5);
  assert.equal(sha256, '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
  assert.ok(await storage.exists(ref));
  await storage.remove(ref);
  assert.equal(await storage.exists(ref), false);
});

test('abort mid-export (cancel) never throws an uncaught stream error', async () => {
  const errors = [];
  const onErr = (e) => errors.push(e);
  process.on('uncaughtException', onErr);
  try {
    for (const fmt of ['csv', 'xlsx']) {
      const w = createWriter(fmt, path.join(dir, `abort.${fmt}`), cols);
      for (let i = 0; i < 5000; i++) await w.write({ name: `row ${i}`, qty: i, when: new Date() });
      await w.abort();
    }
    await new Promise((r) => setTimeout(r, 300));
  } finally {
    process.off('uncaughtException', onErr);
  }
  assert.deepEqual(errors, []);
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
