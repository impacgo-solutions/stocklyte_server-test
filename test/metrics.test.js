'use strict';
// Unit tests for src/utils/metrics.js (PERFORMANCE.txt component 12).
process.env.METRICS_SLOW_QUERY_MS = '5';
process.env.METRICS_SLOW_REQUEST_MS = '5';
process.env.METRICS_SERVER_TIMING = 'true';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const metrics = require('../src/utils/metrics');

const logs = [];
metrics.setLogger({ warn: (o) => logs.push(o), info: () => {}, error: () => {} });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeClient() {
  return {
    query(config, values, cb) {
      const done = typeof values === 'function' ? values : cb;
      if (config && typeof config.submit === 'function') return config;
      if (done) { setTimeout(() => done(null, { rows: [] }), 8); return undefined; }
      return sleep(8).then(() => ({ rows: [] }));
    },
  };
}

function fakeReqRes(path, query = {}) {
  const res = new EventEmitter();
  res.headers = {}; res.statusCode = 200; res.headersSent = false;
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.writeHead = function () { res.headersSent = true; };
  const req = { method: 'GET', headers: {}, url: path, originalUrl: path, query, baseUrl: '', route: null };
  return { req, res };
}

test('instruments promise and callback queries; passes cursors through untouched', async () => {
  const c = fakeClient();
  metrics.instrumentClient(c);
  metrics.instrumentClient(c); // idempotent
  const before = metrics.snapshot().db.queries;
  await c.query('select 1 from products where id = $1', ['secret-value']);
  await new Promise((r) => c.query('select 2', [], () => r()));
  await new Promise((r) => c.query('select 3', () => r()));
  const cursor = { submit() {} };
  assert.equal(c.query(cursor), cursor);
  assert.equal(metrics.snapshot().db.queries - before, 3);
});

test('slow queries are logged with SQL text only — no parameter values, schema masked', async () => {
  const c = fakeClient();
  metrics.instrumentClient(c);
  logs.length = 0;
  await c.query('select * from "acme_corp".admin_users where email = $1', ['person@example.com']);
  const slow = logs.find((l) => l.msg === 'slow query');
  assert.ok(slow, 'logged');
  assert.equal(slow.sql, 'select * from "<schema>".admin_users where email = $1');
  assert.ok(!JSON.stringify(slow).includes('person@example.com'));
  assert.ok(metrics.snapshot().db.recent_slow.length >= 1);
});

test('middleware: request id, Server-Timing, route pattern (not raw URL), per-request DB time', async () => {
  const { req, res } = fakeReqRes('/api/v1/products/123?search=private', { search: 'private', limit: '50' });
  const c = fakeClient();
  metrics.instrumentClient(c);
  await new Promise((resolve) => metrics.middleware(req, res, async () => {
    await c.query('select 1');
    req.baseUrl = '/api/v1/products';
    req.route = { path: '/:id' };
    res.writeHead(200);
    await sleep(6);
    res.emit('finish');
    resolve();
  }));
  assert.match(res.headers['x-request-id'], /^[0-9a-f-]{36}$/);
  assert.match(res.headers['server-timing'], /^db;dur=\d+\.\d;desc="1 queries", app;dur=/);
  const snap = metrics.snapshot();
  const r = snap.http.slowest_routes.find((x) => x.route === 'GET /api/v1/products/:id');
  assert.ok(r, JSON.stringify(snap.http.slowest_routes));
  assert.equal(r.avg_queries, 1);
  assert.ok(snap.http.paginated_lists_ms.count >= 1);
  const slowReq = logs.find((l) => l.msg === 'slow request');
  assert.ok(slowReq && !JSON.stringify(slowReq).includes('private'), 'no query-string values logged');
});

test('a valid incoming X-Request-Id is propagated; an invalid one is replaced', async () => {
  for (const [given, keep] of [['abc12345-trace', true], ['bad id with spaces', false]]) {
    const { req, res } = fakeReqRes('/health');
    req.headers['x-request-id'] = given;
    metrics.middleware(req, res, () => {});
    assert.equal(res.headers['x-request-id'] === given, keep);
  }
});

test('5xx / 4xx are counted per route', async () => {
  const before = metrics.snapshot().http;
  for (const code of [500, 404]) {
    const { req, res } = fakeReqRes('/x');
    metrics.middleware(req, res, () => { res.statusCode = code; res.emit('finish'); });
  }
  const after = metrics.snapshot().http;
  assert.equal(after.errors_5xx - before.errors_5xx, 1);
  assert.equal(after.errors_4xx - before.errors_4xx, 1);
});
