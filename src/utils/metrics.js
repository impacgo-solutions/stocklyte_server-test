'use strict';
// Centralized performance monitoring (PERFORMANCE.txt component 12).
//
// In-process, dependency-free, per API / worker process since start:
//   * HTTP: per route (Express route pattern, never the raw URL) — count,
//     p50/p95/p99/max latency (recent-window samples), 4xx / 5xx counts,
//     DB time and query count per request; pagination & dashboard highlights.
//   * PostgreSQL: query count, latency percentiles, slow queries (> threshold)
//     with route + request id + SQL TEXT ONLY (never parameter values; quoted
//     tenant schema names are masked), pool usage and connection-wait time.
//   * Process: RSS / heap, event-loop delay.
// Redis hit/miss and export-job stats are folded in by GET /admin/metrics.
//
// Nothing here logs passwords, tokens, query-string values, request bodies or
// user ids. Slow requests / queries are logged at WARN with a request id that
// is also returned to the client (X-Request-Id) for correlation.
const { AsyncLocalStorage } = require('async_hooks');
const { randomUUID } = require('crypto');
const { monitorEventLoopDelay, performance } = require('perf_hooks');

const num = (k, d) => (Number.isFinite(Number(process.env[k])) && process.env[k] !== '' && process.env[k] !== undefined ? Number(process.env[k]) : d);
const CFG = {
  enabled: process.env.METRICS_ENABLED !== 'false', // kill switch
  slowRequestMs: num('METRICS_SLOW_REQUEST_MS', 1000),
  slowQueryMs: num('METRICS_SLOW_QUERY_MS', 500),
  window: num('METRICS_WINDOW', 500), // recent samples kept per series for percentiles
  logIntervalMs: num('METRICS_LOG_INTERVAL_MS', 300000), // 0 = off
  serverTiming: process.env.METRICS_SERVER_TIMING
    ? process.env.METRICS_SERVER_TIMING === 'true'
    : process.env.NODE_ENV !== 'production',
};

let logger = null;
function log() {
  if (!logger) logger = require('pino')({ level: process.env.NODE_ENV === 'production' ? 'info' : 'debug' });
  return logger;
}
function setLogger(l) { logger = l; }

const als = new AsyncLocalStorage();
const startedAt = Date.now();

// Fixed-size ring of recent samples + lifetime totals.
class Series {
  constructor() { this.buf = new Float64Array(CFG.window); this.i = 0; this.n = 0; this.count = 0; this.sum = 0; this.max = 0; }
  add(v) {
    this.buf[this.i] = v; this.i = (this.i + 1) % this.buf.length; if (this.n < this.buf.length) this.n++;
    this.count++; this.sum += v; if (v > this.max) this.max = v;
  }
  pct(q) {
    if (!this.n) return null;
    const a = Array.from(this.buf.subarray(0, this.n)).sort((x, y) => x - y);
    return round(a[Math.min(a.length - 1, Math.floor(q * a.length))]);
  }
  summary() {
    return { count: this.count, avg: this.count ? round(this.sum / this.count) : null, p50: this.pct(0.5), p95: this.pct(0.95), p99: this.pct(0.99), max: round(this.max) };
  }
}
const round = (v) => (v === null || v === undefined ? v : Math.round(v * 10) / 10);

const http = { total: 0, s4xx: 0, s5xx: 0, latency: new Series(), routes: new Map(), paged: new Series() };
const db = { queries: 0, slow: 0, errors: 0, latency: new Series(), recentSlow: [], poolWait: new Series(), waitingMax: 0 };
let pool = null;
const loop = monitorEventLoopDelay({ resolution: 20 });
loop.enable();

function routeKey(req) {
  if (req.route && req.route.path) return `${req.method} ${req.baseUrl || ''}${req.route.path === '/' && req.baseUrl ? '' : req.route.path}`;
  return `${req.method} (unmatched)`;
}

// ── HTTP middleware (mount first) ─────────────────────────────────────────
function middleware(req, res, next) {
  if (!CFG.enabled) return next();
  const inId = req.headers['x-request-id'];
  const id = typeof inId === 'string' && /^[A-Za-z0-9_.:-]{8,64}$/.test(inId) ? inId : randomUUID();
  res.setHeader('X-Request-Id', id);
  const ctx = { id, req, route: null, dbMs: 0, queries: 0, t0: performance.now() };
  if (CFG.serverTiming) {
    const writeHead = res.writeHead;
    res.writeHead = function (...args) {
      if (!res.headersSent) {
        res.setHeader('Server-Timing', `db;dur=${ctx.dbMs.toFixed(1)};desc="${ctx.queries} queries", app;dur=${(performance.now() - ctx.t0).toFixed(1)}`);
      }
      return writeHead.apply(this, args);
    };
  }
  res.on('finish', () => {
    const ms = performance.now() - ctx.t0;
    const key = routeKey(req);
    ctx.route = key;
    let r = http.routes.get(key);
    if (!r) { r = { latency: new Series(), db: new Series(), queries: 0, s4xx: 0, s5xx: 0 }; http.routes.set(key, r); }
    r.latency.add(ms); r.db.add(ctx.dbMs); r.queries += ctx.queries;
    http.total++; http.latency.add(ms);
    if (res.statusCode >= 500) { http.s5xx++; r.s5xx++; } else if (res.statusCode >= 400) { http.s4xx++; r.s4xx++; }
    if (req.method === 'GET' && (req.query && (req.query.cursor !== undefined || req.query.limit !== undefined))) http.paged.add(ms);
    if (ms >= CFG.slowRequestMs) {
      log().warn({ msg: 'slow request', route: key, status: res.statusCode, ms: round(ms), db_ms: round(ctx.dbMs), queries: ctx.queries, request_id: id });
    }
  });
  als.run(ctx, next);
}

// ── PostgreSQL instrumentation ────────────────────────────────────────────
const TENANT_IDENT = /"[a-z][a-z0-9_]{2,63}"\./g;
const cleanSql = (sql) => String(sql).replace(/\s+/g, ' ').replace(TENANT_IDENT, '"<schema>".').trim().slice(0, 300);
const TRIVIAL = /^(begin|commit|rollback|select set_config|select pg_(try_)?advisory|listen|unlisten|select 1)\b/i;

function record(sql, ms, failed) {
  const ctx = als.getStore();
  db.queries++; db.latency.add(ms);
  if (failed) db.errors++;
  if (ctx) { ctx.dbMs += ms; ctx.queries++; }
  if (ms >= CFG.slowQueryMs && !TRIVIAL.test(String(sql || '').trim())) {
    db.slow++;
    const entry = { at: new Date().toISOString(), ms: round(ms), route: ctx ? routeOf(ctx) : '(background)', request_id: ctx ? ctx.id : null, sql: cleanSql(sql) };
    db.recentSlow.push(entry); if (db.recentSlow.length > 20) db.recentSlow.shift();
    log().warn({ msg: 'slow query', ...entry });
  }
}
// The route is only known once Express matched it; fall back to the URL path (no query string).
function routeOf(ctx) {
  if (ctx.route) return ctx.route;
  const req = ctx.req;
  if (req.route) return routeKey(req);
  return `${req.method} ${String(req.originalUrl || req.url).split('?')[0]}`;
}

// Wraps one physical pg client's query() — promise and callback forms. Cursor /
// submittable objects (export worker streams) pass through untouched.
function instrumentClient(client) {
  if (client.__metrics) return;
  client.__metrics = true;
  const orig = client.query;
  client.query = function (config, values, cb) {
    if (config && typeof config.submit === 'function') return orig.apply(this, arguments);
    const sql = typeof config === 'string' ? config : config && config.text;
    const t0 = performance.now();
    if (typeof values === 'function' || typeof cb === 'function') {
      const args = Array.from(arguments);
      const i = typeof values === 'function' ? 1 : 2;
      const done = args[i];
      args[i] = function (err, res) { record(sql, performance.now() - t0, !!err); return done.apply(this, arguments); };
      return orig.apply(this, args);
    }
    const p = orig.apply(this, arguments);
    if (p && typeof p.then === 'function') p.then(() => record(sql, performance.now() - t0, false), () => record(sql, performance.now() - t0, true));
    return p;
  };
}

function registerPool(p) {
  pool = p;
  if (!CFG.enabled) return;
  p.on('connect', instrumentClient);
}
function poolWait(ms) {
  db.poolWait.add(ms);
  if (pool && pool.waitingCount > db.waitingMax) db.waitingMax = pool.waitingCount;
}

// ── Snapshot ──────────────────────────────────────────────────────────────
function snapshot({ routes = 40 } = {}) {
  const mem = process.memoryUsage();
  const list = [...http.routes.entries()].map(([route, r]) => ({
    route, ...r.latency.summary(),
    avg_db_ms: r.db.summary().avg, avg_queries: r.latency.count ? round(r.queries / r.latency.count) : 0,
    errors_4xx: r.s4xx, errors_5xx: r.s5xx,
  })).sort((a, b) => (b.p95 || 0) - (a.p95 || 0));
  const pick = (k) => list.find((x) => x.route === k) || null;
  return {
    since: new Date(startedAt).toISOString(),
    uptime_s: Math.round((Date.now() - startedAt) / 1000),
    thresholds: { slow_request_ms: CFG.slowRequestMs, slow_query_ms: CFG.slowQueryMs },
    process: {
      rss_mb: round(mem.rss / 1048576), heap_used_mb: round(mem.heapUsed / 1048576),
      event_loop_delay_ms: { p50: round(loop.percentile(50) / 1e6), p99: round(loop.percentile(99) / 1e6), max: round(loop.max / 1e6) },
    },
    http: {
      requests: http.total, errors_4xx: http.s4xx, errors_5xx: http.s5xx,
      error_rate_5xx: http.total ? round((http.s5xx / http.total) * 1000) / 1000 : 0,
      latency_ms: http.latency.summary(),
      paginated_lists_ms: http.paged.summary(),
      dashboard_ms: pick('GET /api/v1/reports/summary'),
      slowest_routes: list.slice(0, routes),
    },
    db: {
      queries: db.queries, errors: db.errors, latency_ms: db.latency.summary(),
      slow_queries: db.slow, recent_slow: [...db.recentSlow].reverse(),
      pool: pool ? {
        max: pool.options.max, total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount,
        max_waiting_seen: db.waitingMax, acquire_wait_ms: db.poolWait.summary(),
      } : null,
    },
  };
}

let timer = null;
function startPeriodicLog() {
  if (!CFG.logIntervalMs || timer || process.env.NODE_ENV === 'test') return;
  timer = setInterval(() => {
    const s = snapshot({ routes: 3 });
    log().info({
      msg: 'metrics', requests: s.http.requests, errors_5xx: s.http.errors_5xx, p95_ms: s.http.latency_ms.p95,
      db_queries: s.db.queries, db_p95_ms: s.db.latency_ms.p95, slow_queries: s.db.slow_queries,
      pool: s.db.pool && { total: s.db.pool.total, idle: s.db.pool.idle, waiting: s.db.pool.waiting, max_waiting_seen: s.db.pool.max_waiting_seen },
      event_loop_p99_ms: s.process.event_loop_delay_ms.p99, rss_mb: s.process.rss_mb,
      slowest: s.http.slowest_routes.map((r) => `${r.route} p95=${r.p95}ms`),
    });
  }, CFG.logIntervalMs);
  timer.unref();
}

module.exports = { middleware, registerPool, poolWait, instrumentClient, snapshot, setLogger, startPeriodicLog, cleanSql, CFG };
