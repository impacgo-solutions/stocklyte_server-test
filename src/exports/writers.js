'use strict';
// Streaming file writers for background exports: rows are written as they
// arrive from the database cursor — no complete dataset is ever held in
// memory. Both writers honour stream back-pressure.
const fs = require('fs');
const { stringify } = require('csv-stringify');
const ExcelJS = require('exceljs');

const EXCEL_MAX_ROWS = 1048576; // per worksheet, including the header row

// CSV/formula injection: a text cell starting with = + - @ TAB or CR could be
// executed as a formula by Excel / LibreOffice / Sheets. Prefix such TEXT
// values with an apostrophe (OWASP recommendation). Real numbers are written
// as numbers and are never touched.
function neutralize(v) {
  if (typeof v !== 'string' || v === '') return v;
  return /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
}

function toCell(value, type) {
  if (value === null || value === undefined || value === '') return '';
  if (type === 'date') {
    const d = value instanceof Date ? value : new Date(value);
    return Number.isNaN(d.getTime()) ? String(value) : d;
  }
  if (type === 'number') {
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) ? n : String(value);
  }
  return String(value);
}

class CsvWriter {
  constructor(path, columns) {
    this.columns = columns;
    this.out = fs.createWriteStream(path, { flags: 'wx' }); // never overwrite
    this.out.write('﻿'); // UTF-8 BOM: Excel opens it with the right encoding
    this.csv = stringify({
      header: true,
      columns: columns.map((c) => ({ key: c.key, header: c.header })),
      cast: { date: (d) => d.toISOString() },
    });
    // Stream errors must never become uncaught exceptions (they would crash
    // the worker process): remember the first one and surface it to the job.
    this.err = null;
    const onErr = (e) => { if (!this.err) this.err = e; };
    this.csv.on('error', onErr);
    this.out.on('error', onErr);
    this.csv.pipe(this.out);
    this.bytes = 0;
    this.csv.on('data', (chunk) => { this.bytes += chunk.length; });
    this.rows = 0;
  }

  async write(record) {
    if (this.err) throw this.err;
    const row = {};
    for (const c of this.columns) {
      const v = toCell(record[c.key], c.type);
      row[c.key] = c.type === 'string' || typeof v === 'string' ? neutralize(v) : v;
    }
    this.rows++;
    if (!this.csv.write(row)) await new Promise((r) => this.csv.once('drain', r));
  }

  async finish() {
    if (this.err) throw this.err;
    await new Promise((resolve, reject) => {
      this.out.once('finish', resolve);
      this.out.once('error', reject);
      this.csv.end();
    });
  }

  // Stop without crashing: detach the pipe first so buffered CSV is not
  // written into an already-destroyed file stream.
  async abort() {
    this.csv.unpipe(this.out);
    this.csv.destroy();
    this.out.destroy();
  }
}

class XlsxWriter {
  constructor(path, columns, sheetName) {
    this.columns = columns;
    this.sheetBase = String(sheetName || 'Report').replace(/[\\/?*[\]:]/g, ' ').slice(0, 25);
    this.wb = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: path, useStyles: true, useSharedStrings: false });
    this.sheetNo = 0;
    this.rowsInSheet = 0;
    this.rows = 0;
    this.bytes = 0; // known after finish (zip stream)
    this.newSheet();
  }

  newSheet() {
    if (this.ws) this.ws.commit();
    this.sheetNo++;
    const name = this.sheetNo === 1 ? this.sheetBase : `${this.sheetBase} (${this.sheetNo})`;
    this.ws = this.wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
    this.ws.columns = this.columns.map((c) => ({
      header: c.header,
      key: c.key,
      width: c.width || 16,
      style: c.type === 'date' ? { numFmt: 'yyyy-mm-dd hh:mm' } : c.type === 'number' ? { numFmt: '#,##0.###' } : {},
    }));
    this.ws.getRow(1).font = { bold: true };
    this.ws.getRow(1).commit();
    this.rowsInSheet = 1;
  }

  async write(record) {
    if (this.rowsInSheet >= EXCEL_MAX_ROWS) this.newSheet(); // Excel's per-sheet limit
    const row = {};
    for (const c of this.columns) row[c.key] = toCell(record[c.key], c.type);
    this.ws.addRow(row).commit(); // committed rows are flushed to the zip stream
    this.rowsInSheet++;
    this.rows++;
    // Yield periodically so the zip stream can drain (constant memory).
    if (this.rows % 2000 === 0) await new Promise((r) => setImmediate(r));
  }

  async finish() {
    this.ws.commit();
    await this.wb.commit();
  }

  async abort() {
    try { this.ws.commit(); await this.wb.commit(); } catch (_) { /* partial file is deleted by the caller */ }
  }
}

function createWriter(format, path, columns, sheetName) {
  if (format === 'xlsx') return new XlsxWriter(path, columns, sheetName);
  if (format === 'csv') return new CsvWriter(path, columns);
  throw new Error(`Unsupported format ${format}`);
}

module.exports = { createWriter, neutralize, EXCEL_MAX_ROWS };
