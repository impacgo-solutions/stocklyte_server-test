'use strict';
// Redis cache benchmark — BEFORE (Redis off) vs AFTER (Redis on), LOCAL only.
//
//   BENCH_DATABASE_URL=postgres://postgres@localhost:55432/stocklyte_pagtest \
//   BENCH_PGDATA=<data dir of that local cluster, for DB CPU>            \
//   REDIS_HOST=127.0.0.1 REDIS_PORT=6379                                  \
//   node test/cacheBenchmark.js
//
// Optional: BENCH_SIZES=1000,10000,100000  BENCH_CONCURRENCY=50
//           BENCH_REQUESTS=400 (per endpoint per mode)  BENCH_POOL_SIZES=4
//           BENCH_OUT=docs/benchmarks/redis-local.md
//
// For each dataset size it seeds an isolated tenant (cachebench_<n>), starts
// the real API as a separate process (src/index.js) with REDIS_ENABLED=false
// and then =true, and fires concurrent requests at the cached endpoints.
// Reports P50/P95/P99 latency, throughput, PostgreSQL statements + execution
// time (pg_stat_statements when available), PostgreSQL + API CPU seconds,
// Redis hit ratio / memory / keys. Values are measured, never estimated.
//
// SAFETY: refuses database names without "test" and Redis hosts other than
// localhost; creates / drops only cachebench_* schemas and their public rows.
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const DB_URL = process.env.BENCH_DATABASE_URL;
if (!DB_URL || !/test/i.test(new URL(DB_URL).pathname)) { console.error('BENCH_DATABASE_URL must point at a *test* database'); process.exit(2); }
const REDIS_HOST = process.env.REDIS_HOST || '127.0.0.1';
if (!['127.0.0.1', 'localhost', '::1'].includes(REDIS_HOST)) { console.error('Local Redis only (REDIS_HOST must be localhost)'); process.exit(2); }
const REDIS_PORT = process.env.REDIS_PORT || '6379';
const SIZES = (process.env.BENCH_SIZES || '1000,10000,100000').split(',').map(Number);
const CONC = Number(process.env.BENCH_CONCURRENCY) || 50;
const REQS = Number(process.env.BENCH_REQUESTS) || 400;
const POOLS = (process.env.BENCH_POOL_SIZES || '4').split(',').map(Number);
const PGDATA = process.env.BENCH_PGDATA || null;

process.env.DATABASE_URL = DB_URL;
process.env.PGSSL = 'disable';
process.env.JWT_SECRET = 'bench-secret';
const { signAccessToken } = require('../src/utils/jwt');
const { createTenantSchema } = require('../src/utils/tenantProvisioning');
const { seedTenant } = require('./helpers/seed');

const pool = new Pool({ connectionString: DB_URL });
const q = (sql, p) => pool.query(sql, p).then((r) => r.rows);

const ENDPOINTS = [
  ['dashboard summary', '/reports/summary'],
  ['predictions summary', '/predictions/summary'],
  ['transactions summary', '/transactions/summary'],
  ['report by category', '/reports/by-category'],
  ['report by location', '/reports/by-location'],
  ['categories (dropdown)', '/categories'],
  ['locations (dropdown)', '/locations'],
];

const pct = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]; };
const r1 = (x) => Math.round(x * 10) / 10;

// CPU seconds of a process tree (Windows: CIM; elsewhere: ps).
function cpuSeconds(rootPid) {
  if (!rootPid) return null;
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('powershell.exe', ['-NoProfile', '-Command',
        `$p = Get-CimInstance Win32_Process; $ids = @(${rootPid}); $changed = $true; while ($changed) { $changed = $false; foreach ($x in $p) { if ($ids -contains $x.ParentProcessId -and -not ($ids -contains $x.ProcessId)) { $ids += $x.ProcessId; $changed = $true } } }; ($p | Where-Object { $ids -contains $_.ProcessId } | Measure-Object -Property UserModeTime -Sum).Sum + ($p | Where-Object { $ids -contains $_.ProcessId } | Measure-Object -Property KernelModeTime -Sum).Sum`], { encoding: 'utf8' });
      return Number(out.trim()) / 1e7;
    }
    const out = execFileSync('ps', ['-o', 'cputime=', '-p', String(rootPid)], { encoding: 'utf8' });
    const [h, m, s] = out.trim().split(':').map(Number);
    return h * 3600 + m * 60 + s;
  } catch (_) { return null; }
}
const postmasterPid = () => (PGDATA && fs.existsSync(path.join(PGDATA, 'postmaster.pid')) ? Number(fs.readFileSync(path.join(PGDATA, 'postmaster.pid'), 'utf8').split('\n')[0]) : null);

async function pgStats() {
  try {
    const [r] = await q(`select coalesce(sum(calls),0)::bigint calls, coalesce(sum(total_exec_time),0) ms from pg_stat_statements where dbid = (select oid from pg_database where datname = current_database())`);
    return { calls: Number(r.calls), ms: Number(r.ms), source: 'pg_stat_statements' };
  } catch (_) {
    const [r] = await q(`select xact_commit + xact_rollback calls from pg_stat_database where datname = current_database()`);
    return { calls: Number(r.calls), ms: null, source: 'pg_stat_database transactions' };
  }
}

function redisCli(...args) {
  const Redis = require('ioredis');
  const c = new Redis({ host: REDIS_HOST, port: Number(REDIS_PORT), lazyConnect: true, maxRetriesPerRequest: 1 });
  return c.connect().then(() => c.call(...args)).finally(() => c.disconnect());
}

function startApi(port, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'index.js')], {
      env: {
        ...process.env, ...env, PORT: String(port), NODE_ENV: 'production', DISABLE_TRIAL_CRON: 'true',
        RATE_LIMIT_MAX: '100000000', SUPABASE_URL: 'http://127.0.0.1:1', SUPABASE_SERVICE_ROLE_KEY: 'x', SUPABASE_ANON_KEY: 'x',
        JWT_REFRESH_SECRET: 'bench-refresh', PG_POOL_MAX: '20',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let done = false;
    const onData = (d) => { if (!done && /running on port/.test(String(d))) { done = true; resolve(child); } };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => { if (!done) reject(new Error(`API exited ${code}`)); });
    setTimeout(() => { if (!done) reject(new Error('API start timeout')); }, 20000);
  });
}

async function load(base, token, pathname, n, conc) {
  const lat = [];
  let next = 0;
  let errors = 0;
  const t0 = performance.now();
  await Promise.all(Array.from({ length: conc }, async () => {
    while (next < n) {
      next++;
      const s = performance.now();
      try {
        const res = await fetch(base + pathname, { headers: { Authorization: `Bearer ${token}` } });
        await res.arrayBuffer();
        if (res.status !== 200) errors++;
      } catch (_) { errors++; }
      lat.push(performance.now() - s);
    }
  }));
  const secs = (performance.now() - t0) / 1000;
  return { p50: r1(pct(lat, 50)), p95: r1(pct(lat, 95)), p99: r1(pct(lat, 99)), rps: Math.round(n / secs), errors };
}

(async () => {
  try { await q('create extension if not exists pg_stat_statements'); } catch (_) { /* optional */ }
  const results = [];
  let port = 42100;
  for (const size of SIZES) {
    const schema = `cachebench_${size}`;
    await q(`drop schema if exists ${schema} cascade`);
    await q('delete from public.companies where schema_name = $1', [schema]);
    await createTenantSchema(schema);
    await q(`insert into public.companies (name, schema_name, subscription_status) values ($1, $1, 'active')`, [schema]);
    const c = await pool.connect();
    let ids;
    try { ids = await seedTenant(c, schema, { products: size, tx: Math.round(size * 1.2), audit: Math.min(size, 10000), users: 20 }); } finally { c.release(); }
    const token = signAccessToken({ sub: ids.adminId, role: 'admin', tenant_schema: schema });
    const superTok = signAccessToken({ sub: '00000000-0000-0000-0000-00000000bbbb', role: 'super_admin' });
    console.log(`\n== ${size} products seeded (${schema})`);

    const modes = [{ name: 'BEFORE (no Redis)', env: { REDIS_ENABLED: 'false' } }]
      .concat(POOLS.map((ps) => ({ name: `AFTER (Redis, pool ${ps})`, env: { REDIS_ENABLED: 'true', REDIS_HOST, REDIS_PORT, REDIS_POOL_SIZE: String(ps) } })));
    for (const mode of modes) {
      const p = port++;
      const api = await startApi(p, mode.env);
      const base = `http://127.0.0.1:${p}/api/v1`;
      try {
        // one untimed warm-up pass (fills the cache in AFTER mode; JIT / pool warm in both)
        for (const [, ep] of ENDPOINTS) await load(base, token, ep, 3, 1);
        let redisBefore = null;
        if (mode.env.REDIS_ENABLED === 'true') redisBefore = await redisCli('info', 'stats');
        for (const [label, ep] of ENDPOINTS) {
          const pg0 = await pgStats();
          const dbCpu0 = cpuSeconds(postmasterPid());
          const apiCpu0 = cpuSeconds(api.pid);
          const r = await load(base, token, ep, REQS, CONC);
          const pg1 = await pgStats();
          const dbCpu1 = cpuSeconds(postmasterPid());
          const apiCpu1 = cpuSeconds(api.pid);
          const row = {
            size, mode: mode.name, endpoint: label, requests: REQS, concurrency: CONC, ...r,
            db_statements: pg1.calls - pg0.calls - 1, // minus this script's own first stat read (pg_stat_statements counts a statement once it has finished)
            db_exec_ms: pg1.ms != null ? r1(pg1.ms - pg0.ms) : null,
            db_cpu_s: dbCpu0 != null && dbCpu1 != null ? r1(dbCpu1 - dbCpu0) : null,
            api_cpu_s: apiCpu0 != null && apiCpu1 != null ? r1(apiCpu1 - apiCpu0) : null,
          };
          results.push(row);
          console.log(JSON.stringify(row));
        }
        if (mode.env.REDIS_ENABLED === 'true') {
          const st = await (await fetch(`${base}/admin/cache/stats`, { headers: { Authorization: `Bearer ${superTok}` } })).json();
          const mem = await redisCli('info', 'memory');
          const keys = await redisCli('dbsize');
          const statsAfter = await redisCli('info', 'stats');
          const num = (txt, k) => Number((new RegExp(`${k}:(\\d+)`).exec(txt) || [])[1] || 0);
          results.push({
            size, mode: mode.name, endpoint: '(cache totals)',
            api_hit_ratio: st.data.hit_ratio, api_hits: st.data.hits, api_misses: st.data.misses,
            redis_keyspace_hits: num(statsAfter, 'keyspace_hits') - num(redisBefore, 'keyspace_hits'),
            redis_keyspace_misses: num(statsAfter, 'keyspace_misses') - num(redisBefore, 'keyspace_misses'),
            redis_used_memory: (/used_memory_human:(\S+)/.exec(mem) || [])[1], redis_keys: keys,
          });
          console.log(JSON.stringify(results[results.length - 1]));
        }
      } finally {
        api.kill();
      }
    }
    await q(`drop schema if exists ${schema} cascade`);
    await q('delete from public.companies where schema_name = $1', [schema]);
  }

  if (process.env.BENCH_OUT) {
    const lines = ['| size | mode | endpoint | p50 ms | p95 ms | p99 ms | req/s | errors | DB statements | DB exec ms | DB CPU s | API CPU s |', '|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|'];
    for (const r of results.filter((x) => x.endpoint !== '(cache totals)')) {
      lines.push(`| ${r.size} | ${r.mode} | ${r.endpoint} | ${r.p50} | ${r.p95} | ${r.p99} | ${r.rps} | ${r.errors} | ${r.db_statements} | ${r.db_exec_ms ?? '-'} | ${r.db_cpu_s ?? '-'} | ${r.api_cpu_s ?? '-'} |`);
    }
    lines.push('', '| size | mode | API hit ratio | hits | misses | Redis keyspace hits | misses | Redis memory | keys |', '|---|---|---:|---:|---:|---:|---:|---|---:|');
    for (const r of results.filter((x) => x.endpoint === '(cache totals)')) {
      lines.push(`| ${r.size} | ${r.mode} | ${r.api_hit_ratio} | ${r.api_hits} | ${r.api_misses} | ${r.redis_keyspace_hits} | ${r.redis_keyspace_misses} | ${r.redis_used_memory} | ${r.redis_keys} |`);
    }
    fs.mkdirSync(path.dirname(process.env.BENCH_OUT), { recursive: true });
    fs.writeFileSync(process.env.BENCH_OUT, `# Redis cache benchmark (local)\n\nGenerated ${new Date().toISOString()} — ${REQS} requests per endpoint per mode, concurrency ${CONC}.\n\n${lines.join('\n')}\n`);
    console.log(`\nwritten ${process.env.BENCH_OUT}`);
  }
  await pool.end();
})().catch(async (e) => { console.error(e); await pool.end(); process.exit(1); });
