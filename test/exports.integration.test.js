'use strict';
// End-to-end background export test: real API (src/index.js) + real
// PostgreSQL TEST database + the export worker as a SEPARATE process
// (src/worker.js), exactly as deployed.
//
//   EXPORT_TEST_DATABASE_URL=postgres://postgres@localhost:55432/stocklyte_pagtest \
//   node --test --test-force-exit test/exports.integration.test.js
// Optional: EXPORT_TEST_TX (default 120000 transactions in the big tenant).
//
// SAFETY: refuses database names without "test"; creates / drops only
// exptest_* schemas and their public rows; files go to a temp directory.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { seedTenant } = require('./helpers/seed');

const DB_URL = process.env.EXPORT_TEST_DATABASE_URL;
const SKIP = !DB_URL ? 'EXPORT_TEST_DATABASE_URL not set' : false;
const N_TX = Number(process.env.EXPORT_TEST_TX) || 120000;
const PORT = 43000 + Math.floor(Math.random() * 900);
const BASE = `http://127.0.0.1:${PORT}/api/v1`;
const A = 'exptest_a';
const B = 'exptest_b'; // exactly 5,000 transactions
const C = 'exptest_c'; // exactly 5,001 transactions
const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'stocklyte-exports-'));

let pool;
let worker;
let workerDied = null;
const workerLog = [];

if (DB_URL) {
  if (!/test/i.test(new URL(DB_URL).pathname)) throw new Error('Refusing: database name must contain "test"');
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, PGSSL: 'disable', PORT: String(PORT), NODE_ENV: 'test', DISABLE_TRIAL_CRON: 'true',
    JWT_SECRET: 'export-test-secret', JWT_REFRESH_SECRET: 'export-test-refresh',
    SUPABASE_URL: 'http://127.0.0.1:1', SUPABASE_SERVICE_ROLE_KEY: 'x', SUPABASE_ANON_KEY: 'x',
    RATE_LIMIT_MAX: '1000000', REDIS_ENABLED: 'false',
    EXPORT_STORAGE_DIR: STORE, EXPORT_POLL_MS: '500', EXPORT_STALE_MS: '4000', EXPORT_MAX_ACTIVE_PER_USER: '3',
  });
}

function startWorkerProcess() {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'worker.js')], {
    env: { ...process.env, EXPORT_WORKER_CONCURRENCY: '2' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const onLine = (buf) => String(buf).split('\n').filter(Boolean).forEach((l) => { try { workerLog.push(JSON.parse(l)); } catch (_) { /* plain line */ } });
  child.stdout.on('data', onLine);
  child.stderr.on('data', (d) => process.stderr.write(`[worker] ${d}`));
  child.on('exit', (code, signal) => { if (!child.expectedExit) workerDied = `worker exited unexpectedly (code ${code}, signal ${signal})`; });
  return child;
}

async function call(pathname, token, { method = 'GET', body, raw = false } = {}) {
  const t0 = performance.now();
  const res = await fetch(`${BASE}${pathname}`, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const ms = performance.now() - t0;
  if (raw) return { status: res.status, headers: res.headers, buf: Buffer.from(await res.arrayBuffer()), ms };
  return { status: res.status, json: await res.json(), ms };
}

async function waitDone(id, token, { timeoutMs = 600000, onProgress } = {}) {
  const t0 = Date.now();
  for (;;) {
    const r = await call(`/exports/${id}`, token);
    const s = r.json.data;
    if (onProgress) onProgress(s);
    if (['completed', 'failed', 'cancelled', 'expired'].includes(s.status)) return s;
    if (workerDied) throw new Error(workerDied);
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout waiting for ${id} (${s.status})`);
    await new Promise((r2) => setTimeout(r2, 300));
  }
}

const csvRows = (buf) => {
  const text = buf.toString('utf8').replace(/^﻿/, '');
  // count records = newline-terminated lines outside quotes, minus header
  let n = 0; let q = false;
  for (const ch of text) { if (ch === '"') q = !q; else if (ch === '\n' && !q) n++; }
  return n - 1;
};

test('background exports end-to-end', { skip: SKIP, timeout: 3 * 3600000 }, async (t) => {
  const { Pool } = require('pg');
  pool = new Pool({ connectionString: DB_URL });
  const q = (sql, p) => pool.query(sql, p).then((r) => r.rows);
  const { createTenantSchema } = require('../src/utils/tenantProvisioning');
  const { signAccessToken } = require('../src/utils/jwt');

  for (const s of [A, B, C]) {
    await q(`delete from public.export_jobs where tenant_schema = $1`, [s]);
    await q(`drop schema if exists ${s} cascade`);
    await q('delete from public.tenant_user_index where schema_name = $1', [s]);
    await q('delete from public.companies where schema_name = $1', [s]);
    await createTenantSchema(s);
    await q(`insert into public.companies (name, schema_name, subscription_status) values ($1, $1, 'active')`, [s]);
  }
  const ids = {};
  const client = await pool.connect();
  try {
    ids[A] = await seedTenant(client, A, { products: Math.max(1000, Math.round(N_TX / 10)), tx: N_TX, audit: 100, users: 10 });
    ids[B] = await seedTenant(client, B, { products: 50, tx: 5000, audit: 10, users: 2 });
    ids[C] = await seedTenant(client, C, { products: 50, tx: 5001, audit: 10, users: 2 });
  } finally { client.release(); }
  const staffA = (await q(`select id from ${A}.admin_users where role = 'staff' order by email limit 1`))[0].id;
  const tok = {
    admin: signAccessToken({ sub: ids[A].adminId, role: 'admin', tenant_schema: A }),
    manager: signAccessToken({ sub: ids[A].managerId, role: 'manager', tenant_schema: A, location_id: ids[A].locs[0] }),
    staff: signAccessToken({ sub: staffA, role: 'staff', tenant_schema: A, location_id: ids[A].locs[0] }),
    adminB: signAccessToken({ sub: ids[B].adminId, role: 'admin', tenant_schema: B }),
    adminC: signAccessToken({ sub: ids[C].adminId, role: 'admin', tenant_schema: C }),
    superAdmin: signAccessToken({ sub: '00000000-0000-0000-0000-00000000cccc', role: 'super_admin' }),
  };

  require('../src/index');
  for (let i = 0; i < 50; i++) { try { await fetch(`http://127.0.0.1:${PORT}/health`); break; } catch (_) { await new Promise((r) => setTimeout(r, 100)); } }
  worker = startWorkerProcess();
  t.diagnostic(`seeded ${N_TX} transactions in ${A}; worker pid ${worker.pid}; store ${STORE}`);
  const perf = [];

  await t.test('job creation returns immediately with a job id (queued), worker completes it, file downloads', async () => {
    const r = await call('/exports', tok.admin, { method: 'POST', body: { report_type: 'transactions', format: 'csv' } });
    assert.equal(r.status, 202);
    assert.ok(['queued', 'processing'].includes(r.json.data.status));
    assert.match(r.json.data.job_id, /^[0-9a-f-]{36}$/);
    assert.ok(r.ms < 500, `create took ${Math.round(r.ms)} ms`);
    const seen = new Set();
    const done = await waitDone(r.json.data.job_id, tok.admin, { onProgress: (s) => seen.add(s.status) });
    assert.equal(done.status, 'completed', done.error);
    assert.equal(done.progress, 100);
    const d = await call(`/exports/${done.job_id}/download`, tok.admin, { raw: true });
    assert.equal(d.status, 200);
    assert.match(d.headers.get('content-disposition'), /attachment; filename="transactions-.*\.csv"/);
    const [{ n }] = await q(`select count(*)::int n from ${A}.stock_transactions`);
    assert.equal(csvRows(d.buf), n, 'every transaction exported once');
    assert.equal(done.processed_records, n);
    // totals match the report screen's own summary endpoint
    const sum = await call('/transactions/summary', tok.admin);
    assert.equal(sum.json.data.total_count, n);
    perf.push({ case: `transactions CSV (${n} rows)`, create_ms: Math.round(r.ms), file_mb: +(d.buf.length / 1048576).toFixed(1) });
  });

  await t.test('XLSX of the same data: readable workbook, same row count, typed cells', async () => {
    const r = await call('/exports', tok.admin, { method: 'POST', body: { report_type: 'transactions', format: 'xlsx' } });
    const done = await waitDone(r.json.data.job_id, tok.admin);
    assert.equal(done.status, 'completed', done.error);
    const d = await call(`/exports/${done.job_id}/download`, tok.admin, { raw: true });
    const f = path.join(STORE, 'check.xlsx');
    fs.writeFileSync(f, d.buf);
    const ExcelJS = require('exceljs');
    let rows = 0; let typed = false;
    const reader = new ExcelJS.stream.xlsx.WorkbookReader(f, { worksheets: 'emit', sharedStrings: 'cache', styles: 'cache' });
    for await (const ws of reader) {
      for await (const row of ws) {
        if (row.number === 1) { assert.equal(row.getCell(1).value, 'ID'); continue; }
        rows++;
        if (!typed && typeof row.getCell(5).value === 'number' && row.getCell(10).value instanceof Date) typed = true;
      }
    }
    const [{ n }] = await q(`select count(*)::int n from ${A}.stock_transactions`);
    assert.equal(rows, n);
    assert.ok(typed, 'quantity is a number and date is a date');
    perf.push({ case: `transactions XLSX (${n} rows)`, file_mb: +(d.buf.length / 1048576).toFixed(1) });
  });

  await t.test('exactly 5,000 and 5,001 records (batch boundary)', async () => {
    for (const [tk, n] of [[tok.adminB, 5000], [tok.adminC, 5001]]) {
      const r = await call('/exports', tk, { method: 'POST', body: { report_type: 'transactions', format: 'csv' } });
      const done = await waitDone(r.json.data.job_id, tk);
      assert.equal(done.status, 'completed');
      const d = await call(`/exports/${done.job_id}/download`, tk, { raw: true });
      assert.equal(csvRows(d.buf), n);
    }
  });

  await t.test('filters + date range + warehouse scope match the report screen exactly', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const filters = { type: 'out,transfer', location_id: ids[A].locs[1], from_date: '2026-01-01', to_date: today };
    const r = await call('/exports', tok.admin, { method: 'POST', body: { report_type: 'transactions', format: 'csv', filters } });
    const done = await waitDone(r.json.data.job_id, tok.admin);
    const d = await call(`/exports/${done.job_id}/download`, tok.admin, { raw: true });
    const screen = await call(`/transactions/summary?${new URLSearchParams(filters)}`, tok.admin);
    assert.equal(csvRows(d.buf), screen.json.data.total_count, 'same rows as the filtered screen');
    // manager: own warehouse only, whatever they ask for
    const m = await call('/exports', tok.manager, { method: 'POST', body: { report_type: 'current_stock', format: 'csv', filters: { location_id: ids[A].locs[1] } } });
    const md = await waitDone(m.json.data.job_id, tok.manager);
    const mf = await call(`/exports/${md.job_id}/download`, tok.manager, { raw: true });
    const [{ n }] = await q(`select count(*)::int n from ${A}.stock where location_id = $1`, [ids[A].locs[0]]);
    assert.equal(csvRows(mf.buf), n, 'manager export pinned to own warehouse');
    const legacy = await call('/reports/current-stock', tok.manager);
    assert.equal(legacy.json.data.length, n, 'same as the screen');
  });

  await t.test('every existing export type works (current stock, transfers, product requests, predictions)', async () => {
    for (const rt of ['current_stock', 'transfers', 'product_requests', 'predictions']) {
      const r = await call('/exports', tok.admin, { method: 'POST', body: { report_type: rt, format: 'xlsx' } });
      assert.equal(r.status, 202, JSON.stringify(r.json));
      const done = await waitDone(r.json.data.job_id, tok.admin);
      assert.equal(done.status, 'completed', `${rt}: ${done.error}`);
    }
  });

  await t.test('security: tenant isolation, ownership, unguessable ids, validation', async () => {
    const r = await call('/exports', tok.staff, { method: 'POST', body: { report_type: 'product_requests', format: 'csv' } });
    const id = r.json.data.job_id;
    await waitDone(id, tok.staff);
    assert.equal((await call(`/exports/${id}`, tok.adminB)).status, 404, 'other tenant: not found');
    assert.equal((await call(`/exports/${id}/download`, tok.adminB, { raw: true })).status, 404);
    assert.equal((await call(`/exports/${id}`, tok.manager)).status, 404, 'other user in same tenant: not found');
    assert.equal((await call(`/exports/${id}`, tok.admin)).status, 200, 'tenant admin may see it');
    assert.equal((await call('/exports/not-a-uuid', tok.admin)).status, 404);
    assert.equal((await call('/exports/00000000-0000-0000-0000-000000000000', tok.admin)).status, 404);
    const bad = [
      [{ report_type: 'secret_table', format: 'csv' }, 400],
      [{ report_type: 'transactions', format: 'pdf' }, 400],
      [{ report_type: 'transactions', format: 'csv', filters: { location_id: "x' or 1=1--" } }, 400],
      [{ report_type: 'transactions', format: 'csv', filters: { evil: 1 } }, 400],
    ];
    for (const [body, st] of bad) assert.equal((await call('/exports', tok.admin, { method: 'POST', body })).status, st, JSON.stringify(body));
    assert.equal((await fetch(`${BASE}/exports`)).status, 401, 'no token');
    assert.equal((await call('/exports', tok.superAdmin, { method: 'POST', body: { report_type: 'transactions', format: 'csv' } })).status, 403);
    // no storage paths leak
    const j = (await call(`/exports/${id}`, tok.staff)).json;
    assert.ok(!JSON.stringify(j).includes(STORE.replace(/\\/g, '\\\\')) && !('storage_ref' in j.data));
  });

  await t.test('duplicate requests are folded; per-user limit returns 429', async () => {
    // Pause the worker so jobs stay active (a small export finishes in ~50 ms,
    // after which an identical request is — correctly — a NEW export).
    worker.expectedExit = true;
    worker.kill('SIGTERM');
    await new Promise((x) => worker.once('exit', x));
    const body = { report_type: 'transactions', format: 'csv', filters: { type: 'in' } };
    const [r1, r2] = await Promise.all([call('/exports', tok.admin, { method: 'POST', body }), call('/exports', tok.admin, { method: 'POST', body })]);
    assert.equal(r1.json.data.job_id, r2.json.data.job_id, 'same active job');
    assert.ok([r1.status, r2.status].includes(200), 'one was deduped');
    // fill the user's 3 slots with jobs that wait (run_after in future)
    await q(`update public.export_jobs set run_after = now() + interval '1 hour' where tenant_schema = $1 and status = 'queued'`, [A]);
    const made = [];
    for (const type of ['out', 'transfer', 'adjustment', 'damage']) {
      const r = await call('/exports', tok.admin, { method: 'POST', body: { report_type: 'transactions', format: 'csv', filters: { type } } });
      made.push(r.status);
      if (r.json.data && r.json.data.job_id) await q(`update public.export_jobs set run_after = now() + interval '1 hour' where id = $1 and status = 'queued'`, [r.json.data.job_id]);
    }
    assert.ok(made.includes(429), `statuses ${made}`);
    // cancel everything still waiting
    const list = (await call('/exports?limit=50', tok.admin)).json.data.filter((j) => j.status === 'queued' || j.status === 'processing');
    for (const j of list) assert.equal((await call(`/exports/${j.job_id}/cancel`, tok.admin, { method: 'POST' })).json.data.status, 'cancelled');
    const cancelled = list[0];
    assert.equal((await call(`/exports/${cancelled.job_id}/download`, tok.admin, { raw: true })).status, 409, 'cancelled: no file');
    worker = startWorkerProcess(); // resume
  });

  await t.test('permanent failure is recorded and notified once; retry creates a fresh job', async () => {
    const victim = (await q(`select id from ${A}.admin_users where role = 'staff' order by email offset 1 limit 1`))[0].id;
    const vt = signAccessToken({ sub: victim, role: 'staff', tenant_schema: A, location_id: ids[A].locs[0] });
    const r = await call('/exports', vt, { method: 'POST', body: { report_type: 'current_stock', format: 'csv' } });
    // the requester is deactivated before the worker runs -> must not export
    await q(`update public.export_jobs set run_after = now() + interval '2 seconds' where id = $1`, [r.json.data.job_id]);
    await q(`update ${A}.admin_users set is_active = false where id = $1`, [victim]);
    const done = await waitDone(r.json.data.job_id, vt);
    assert.equal(done.status, 'failed');
    assert.match(done.error, /no longer active/);
    const notes = await q(`select type, title, message from ${A}.notifications where related_export_id = $1`, [done.job_id]);
    assert.equal(notes.length, 1, 'exactly one notification');
    assert.equal(notes[0].type, 'export');
    assert.match(notes[0].message, /could not be generated/);
    await q(`update ${A}.admin_users set is_active = true where id = $1`, [victim]);
    const retry = await call(`/exports/${done.job_id}/retry`, vt, { method: 'POST' });
    assert.equal(retry.status, 202);
    assert.notEqual(retry.json.data.job_id, done.job_id);
    assert.equal((await waitDone(retry.json.data.job_id, vt)).status, 'completed');
  });

  await t.test('worker crash mid-export: job is reclaimed and completes; no partial file left', async () => {
    const r = await call('/exports', tok.admin, { method: 'POST', body: { report_type: 'transactions', format: 'xlsx', filters: { type: 'out' } } });
    const id = r.json.data.job_id;
    // wait until it is processing, then kill the worker hard
    for (let i = 0; i < 200; i++) { const s = (await call(`/exports/${id}`, tok.admin)).json.data; if (s.status === 'processing' && s.processed_records > 0) break; await new Promise((x) => setTimeout(x, 50)); }
    worker.expectedExit = true;
    worker.kill('SIGKILL');
    await new Promise((x) => setTimeout(x, 300));
    const mid = (await call(`/exports/${id}`, tok.admin)).json.data;
    assert.ok(['processing', 'completed'].includes(mid.status));
    worker = startWorkerProcess(); // reaper requeues once the heartbeat is stale (4 s here)
    const done = await waitDone(id, tok.admin);
    assert.equal(done.status, 'completed', done.error);
    const parts = [];
    (function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (p.endsWith('.part')) parts.push(p); } })(STORE);
    assert.deepEqual(parts, [], 'no leftover partial files');
  });

  await t.test('completion notification; expiry deletes the file and blocks download; history pages by cursor', async () => {
    const r = await call('/exports', tok.manager, { method: 'POST', body: { report_type: 'transfers', format: 'csv' } });
    const done = await waitDone(r.json.data.job_id, tok.manager);
    const notes = await q(`select type, message from ${A}.notifications where related_export_id = $1 and user_id = $2`, [done.job_id, ids[A].managerId]);
    assert.equal(notes.length, 1);
    assert.match(notes[0].message, /is ready for download/);
    const n = await call('/notifications?limit=5', tok.manager);
    assert.ok(n.json.data.some((x) => x.related_export_id === done.job_id), 'visible in the notifications API');
    // expire it
    await q(`update public.export_jobs set expires_at = now() - interval '1 minute' where id = $1`, [done.job_id]);
    assert.equal((await call(`/exports/${done.job_id}/download`, tok.manager, { raw: true })).status, 410);
    const { sweep } = require('../src/exports/worker');
    await sweep();
    const [row] = await q(`select status, storage_ref from public.export_jobs where id = $1`, [done.job_id]);
    assert.deepEqual([row.status, row.storage_ref], ['expired', null]);
    // history: cursor pages, newest first, no duplicates
    const seen = [];
    let page = await call('/exports?limit=2', tok.admin);
    for (;;) {
      seen.push(...page.json.data.map((j) => j.job_id));
      if (!page.json.pagination.has_more) break;
      page = await call(`/exports?limit=2&cursor=${encodeURIComponent(page.json.pagination.next_cursor)}`, tok.admin);
    }
    const [{ c }] = await q(`select count(*)::int c from public.export_jobs where tenant_schema = $1`, [A]);
    assert.equal(seen.length, c);
    assert.equal(new Set(seen).size, c);
    const mine = (await call('/exports?limit=50', tok.manager)).json.data;
    assert.ok(mine.every((j) => j.requested_by === ids[A].managerId), 'non-admins see only their own');
  });

  await t.test('large export does not slow normal API requests; concurrent exports', async () => {
    const lat = async () => { const xs = []; for (let i = 0; i < 20; i++) xs.push((await call('/products?limit=50', tok.admin)).ms); xs.sort((a, b) => a - b); return xs[10]; };
    const idle = await lat();
    const jobs = await Promise.all([
      call('/exports', tok.admin, { method: 'POST', body: { report_type: 'transactions', format: 'xlsx', filters: { type: 'in' } } }),
      call('/exports', tok.adminB, { method: 'POST', body: { report_type: 'transactions', format: 'csv' } }),
      call('/exports', tok.adminC, { method: 'POST', body: { report_type: 'transactions', format: 'xlsx' } }),
    ]);
    const busy = await lat();
    const results = await Promise.all(jobs.map((j, i) => waitDone(j.json.data.job_id, [tok.admin, tok.adminB, tok.adminC][i])));
    assert.ok(results.every((x) => x.status === 'completed'));
    t.diagnostic(`API p50 /products: idle ${idle.toFixed(1)} ms, during 3 exports ${busy.toFixed(1)} ms`);
    perf.push({ case: 'API p50 /products while 3 exports run', idle_ms: +idle.toFixed(1), busy_ms: +busy.toFixed(1) });
  });

  await t.test('monitoring: super-admin export stats', async () => {
    const s = await call('/admin/exports/stats', tok.superAdmin);
    assert.equal(s.status, 200);
    assert.ok(s.json.data.completed > 0 && s.json.data.failed > 0 && s.json.data.records_exported > 0);
    t.diagnostic(`STATS ${JSON.stringify(s.json.data)}`);
  });

  const runs = workerLog.filter((l) => l.msg === 'export completed').map((l) => ({ type: l.type, format: l.format, rows: l.rows, mb: +(l.bytes / 1048576).toFixed(1), ms: l.ms, queue_wait_ms: l.queue_wait_ms, peak_rss_mb: l.peak_rss_mb }));
  t.diagnostic(`WORKER ${JSON.stringify(runs)}`);
  t.diagnostic(`PERF ${JSON.stringify(perf)}`);
});

test.after(async () => {
  if (worker) { worker.expectedExit = true; worker.kill('SIGTERM'); }
  if (!pool) return;
  for (const s of [A, B, C]) {
    await pool.query('delete from public.export_jobs where tenant_schema = $1', [s]).catch(() => {});
    await pool.query(`drop schema if exists ${s} cascade`).catch(() => {});
    await pool.query('delete from public.tenant_user_index where schema_name = $1', [s]).catch(() => {});
    await pool.query('delete from public.companies where schema_name = $1', [s]).catch(() => {});
  }
  await pool.end();
  fs.rmSync(STORE, { recursive: true, force: true });
});
