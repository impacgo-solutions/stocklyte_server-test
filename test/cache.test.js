'use strict';
// Unit tests for the Redis cache service (src/utils/cache.js), against
// ioredis-mock (in-memory Redis). Run: node --test test/cache.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const RedisMock = require('ioredis-mock');

process.env.REDIS_URL = 'redis://mock:6379';
process.env.REDIS_BREAKER_MS = '150';
const cache = require('../src/utils/cache');

// ioredis-mock shares one in-memory store across instances: start each test empty.
async function fresh() {
  const r = new RedisMock();
  r.status = 'ready';
  await r.flushall();
  cache._setClient(r, { resetBreaker: true });
  for (const k of Object.keys(cache.metrics)) if (typeof cache.metrics[k] === 'number') cache.metrics[k] = 0;
  return r;
}
const spec = (over = {}) => ({ tenant: 'tenant_a', group: 'catalog', resource: 'categories.list', ttl: 60, ...over });

test('first request misses, identical second request hits (compute runs once)', async () => {
  await fresh();
  let calls = 0;
  const compute = async () => { calls++; return [{ id: 1, name: 'A' }]; };
  const a = await cache.getOrSet(spec(), compute);
  const b = await cache.getOrSet(spec(), compute);
  assert.equal(a.status, 'miss');
  assert.equal(b.status, 'hit');
  assert.deepEqual(b.value, a.value);
  assert.equal(calls, 1);
});

test('every key gets a TTL (data keys with ±10 % jitter, version keys too)', async () => {
  const r = await fresh();
  await cache.getOrSet(spec({ ttl: 100 }), async () => ({ x: 1 }));
  await cache.invalidate('tenant_a', ['catalog']);
  const keys = await r.keys('stocklyte:*');
  assert.ok(keys.length >= 2);
  for (const k of keys) {
    const pttl = await r.pttl(k);
    assert.ok(pttl > 0, `${k} has a TTL`);
    if (!k.includes(':ver:')) assert.ok(pttl >= 89000 && pttl <= 110000, `${k} jittered TTL ${pttl}`);
  }
});

test('entry expires after its TTL', async () => {
  await fresh();
  let calls = 0;
  const compute = async () => ++calls;
  await cache.getOrSet(spec({ ttl: 0.2 }), compute);
  assert.equal((await cache.getOrSet(spec({ ttl: 0.2 }), compute)).status, 'hit');
  await new Promise((r) => setTimeout(r, 300));
  const after = await cache.getOrSet(spec({ ttl: 0.2 }), compute);
  assert.equal(after.status, 'miss');
  assert.equal(calls, 2);
});

test('invalidate() bumps the group version: only that tenant + group is refreshed', async () => {
  await fresh();
  let n = 0;
  const c = async () => ++n;
  await cache.getOrSet(spec(), c); // tenant_a catalog
  await cache.getOrSet(spec({ tenant: 'tenant_b' }), c); // tenant_b catalog
  await cache.getOrSet(spec({ group: 'locations', resource: 'locations.list' }), c); // tenant_a locations
  await cache.invalidate('tenant_a', ['catalog']);
  assert.equal((await cache.getOrSet(spec(), c)).status, 'miss', 'invalidated');
  assert.equal((await cache.getOrSet(spec({ tenant: 'tenant_b' }), c)).status, 'hit', 'other tenant untouched');
  assert.equal((await cache.getOrSet(spec({ group: 'locations', resource: 'locations.list' }), c)).status, 'hit', 'other group untouched');
  assert.equal(cache.metrics.invalidations, 1);
});

test('tenant, authorization scope and parameters all produce distinct entries', async () => {
  await fresh();
  const seen = [];
  const c = (tag) => async () => { seen.push(tag); return tag; };
  const results = [
    await cache.getOrSet(spec({ scope: 'all' }), c('admin')),
    await cache.getOrSet(spec({ scope: 'loc-1' }), c('manager1')),
    await cache.getOrSet(spec({ scope: 'loc-2' }), c('manager2')),
    await cache.getOrSet(spec({ tenant: 'tenant_b', scope: 'all' }), c('tenantB')),
    await cache.getOrSet(spec({ params: { search: 'milk' } }), c('search')),
    await cache.getOrSet(spec({ params: { search: 'milk', active: 'true' } }), c('search+active')),
  ];
  assert.deepEqual(results.map((r) => r.value), ['admin', 'manager1', 'manager2', 'tenantB', 'search', 'search+active']);
  assert.ok(results.every((r) => r.status === 'miss'));
  // parameter order / empty values do not create duplicates
  const same = await cache.getOrSet(spec({ params: { active: 'true', search: 'milk', limit: '' } }), c('dup'));
  assert.equal(same.status, 'hit');
  assert.equal(same.value, 'search+active');
});

test('key format: lowercase, tenant + group + version + resource + scope + params hash; rejects bad tenants', () => {
  const k = cache.cacheKey({ tenant: 'impacgo_demo', group: 'inventory', version: '3', resource: 'Reports.Summary', scope: 'ALL', params: { b: 2, a: 1 } });
  assert.match(k, /^stocklyte:impacgo_demo:inventory:v3:reports\.summary:all:[0-9a-f]{16}$/);
  assert.equal(cache.paramsHash({ a: 1, b: 2 }), cache.paramsHash({ b: 2, a: 1 }));
  assert.throws(() => cache.cacheKey({ tenant: 'x;flushall', group: 'g', version: '0', resource: 'r' }));
  assert.throws(() => cache.cacheKey({ tenant: undefined, group: 'g', version: '0', resource: 'r' }));
  assert.ok(!k.includes('token') && !k.includes('password'));
});

test('serialization: dates, numbers, nulls, nested objects round-trip as the API would send them', async () => {
  await fresh();
  const when = new Date('2026-11-25T10:20:30.123Z');
  const value = { n: 12.5, big: 1234567, d: when, nothing: null, list: [{ id: 'u', q: 0 }], flag: false };
  await cache.getOrSet(spec(), async () => value);
  const hit = await cache.getOrSet(spec(), async () => null);
  assert.equal(hit.status, 'hit');
  assert.deepEqual(hit.value, JSON.parse(JSON.stringify(value)), 'identical to what res.json() sends');
  assert.equal(hit.value.d, '2026-11-25T10:20:30.123Z');
});

test('stampede: 20 concurrent identical misses run the query once', async () => {
  await fresh();
  let calls = 0;
  const slow = async () => { calls++; await new Promise((r) => setTimeout(r, 50)); return 'v'; };
  const out = await Promise.all(Array.from({ length: 20 }, () => cache.getOrSet(spec({ lock: true }), slow)));
  assert.equal(calls, 1);
  assert.ok(out.every((r) => r.value === 'v'));
  assert.equal(cache.metrics.coalesced, 19);
});

test('Redis failure: falls back to PostgreSQL result, opens the breaker, recovers automatically', async () => {
  await fresh();
  const broken = { status: 'ready', get: async () => { throw Object.assign(new Error('boom'), { code: 'ECONNRESET' }); } };
  cache._setClient(broken);
  let calls = 0;
  const c = async () => { calls++; return 'from-db'; };
  const r1 = await cache.getOrSet(spec(), c);
  assert.deepEqual([r1.status, r1.value], ['bypass', 'from-db']);
  const t0 = Date.now();
  const r2 = await cache.getOrSet(spec(), c); // breaker open: Redis not even tried
  assert.deepEqual([r2.status, r2.value], ['bypass', 'from-db']);
  assert.ok(Date.now() - t0 < 50, 'no added latency while Redis is down');
  assert.ok(cache.metrics.errors >= 1 && cache.metrics.breakerTrips >= 1);
  // Redis back after the breaker window -> caching resumes
  const healthy = new RedisMock(); healthy.status = 'ready'; await healthy.flushall();
  cache._setClient(healthy); // Redis is back, but the breaker is still open:
  assert.equal((await cache.getOrSet(spec(), c)).status, 'bypass', 'not retried inside the breaker window');
  await new Promise((res) => setTimeout(res, 160)); // window (150 ms) elapses
  assert.equal((await cache.getOrSet(spec(), c)).status, 'miss');
  assert.equal((await cache.getOrSet(spec(), c)).status, 'hit');
  // invalidate() never throws even when Redis is broken
  cache._setClient(broken);
  broken.multi = () => { throw new Error('down'); };
  await cache.invalidate('tenant_a', ['catalog']);
});

test('not configured: pure pass-through, nothing cached, no errors', async () => {
  const saved = process.env.REDIS_URL;
  delete process.env.REDIS_URL;
  cache._setClient(null);
  try {
    let calls = 0;
    const c = async () => ++calls;
    assert.deepEqual(await cache.getOrSet(spec(), c), { value: 1, status: 'bypass' });
    assert.deepEqual(await cache.getOrSet(spec(), c), { value: 2, status: 'bypass' });
    await cache.invalidate('tenant_a', ['catalog']);
    assert.equal((await cache.stats()).enabled, false);
  } finally {
    process.env.REDIS_URL = saved;
  }
});

test('large payloads are gzip-compressed in Redis (only when smaller) and round-trip exactly', async () => {
  const r = await fresh();
  const big = Array.from({ length: 2000 }, (_, i) => ({ id: `row-${i}`, name: 'Product name that repeats a lot', qty: i }));
  await cache.getOrSet(spec({ resource: 'big' }), async () => big);
  const [k] = (await r.keys('stocklyte:tenant_a:catalog:*')).filter((x) => x.includes(':big:'));
  const raw = await r.get(k);
  assert.ok(raw.startsWith('gz:'), 'stored compressed');
  assert.ok(raw.length < JSON.stringify(big).length / 3, `compressed ${raw.length} vs ${JSON.stringify(big).length}`);
  const hit = await cache.getOrSet(spec({ resource: 'big' }), async () => null);
  assert.equal(hit.status, 'hit');
  assert.deepEqual(hit.value, big);
  assert.equal(cache.metrics.compressed, 1);
  assert.equal(cache.encode({ a: 1 }), '{"a":1}', 'small payloads stay plain JSON');
});

test('payload cap: results over REDIS_MAX_PAYLOAD_BYTES are served but never cached', async () => {
  await fresh();
  // incompressible ~1.5 MB payload
  const crypto = require('crypto');
  const huge = crypto.randomBytes(1100 * 1024).toString('base64');
  let calls = 0;
  const c = async () => { calls++; return huge; };
  assert.equal((await cache.getOrSet(spec({ resource: 'huge' }), c)).value, huge);
  assert.equal((await cache.getOrSet(spec({ resource: 'huge' }), c)).status, 'miss');
  assert.equal(calls, 2);
  assert.equal(cache.metrics.tooLarge, 2);
});

test('cache penetration: empty / not-found results are cached, but only briefly', async () => {
  const r = await fresh();
  let calls = 0;
  const notFound = async () => { calls++; return null; };
  await cache.getOrSet(spec({ resource: 'missing', ttl: 900 }), notFound);
  for (let i = 0; i < 5; i++) assert.equal((await cache.getOrSet(spec({ resource: 'missing', ttl: 900 }), notFound)).status, 'hit');
  assert.equal(calls, 1, 'repeated lookups of a missing record do not hit the DB');
  const [k] = (await r.keys('stocklyte:*')).filter((x) => x.includes(':missing:'));
  assert.ok((await r.pttl(k)) <= 33000, 'negative entries use the short TTL, not 15 min');
});

test('eviction-safe versions: a lost version counter can never resurrect old entries', async () => {
  const r = await fresh();
  let n = 0;
  const c = async () => ++n;
  await cache.getOrSet(spec(), c); // generation 1 cached
  await cache.invalidate('tenant_a', ['catalog']);
  await cache.getOrSet(spec(), c); // generation 2 cached
  await r.del(cache.versionKey('tenant_a', 'catalog')); // simulate LRU eviction of the counter
  const after = await cache.getOrSet(spec(), c);
  assert.equal(after.status, 'miss', 'fresh token, not 0 — older entries are unreachable');
  assert.equal(after.value, 3);
});

test('REDIS_ENABLED=false turns the cache off without removing its config', async () => {
  await fresh();
  process.env.REDIS_ENABLED = 'false';
  try {
    let calls = 0;
    const c = async () => ++calls;
    assert.equal((await cache.getOrSet(spec({ resource: 'flag' }), c)).status, 'bypass');
    assert.equal((await cache.getOrSet(spec({ resource: 'flag' }), c)).status, 'bypass');
    assert.equal(calls, 2);
  } finally {
    delete process.env.REDIS_ENABLED;
  }
});

test('concurrent update race: a value computed before a write is never served after it', async () => {
  await fresh();
  let db = 'old';
  let release;
  const gate = new Promise((r) => { release = r; });
  let started;
  const readStarted = new Promise((r) => { started = r; });
  // Request A misses and reads the OLD value from the DB, slowly…
  const slowRead = cache.getOrSet(spec({ resource: 'race' }), async () => { const v = db; started(); await gate; return v; });
  await readStarted;
  // …meanwhile a write commits and invalidates:
  db = 'new';
  await cache.invalidate('tenant_a', ['catalog']);
  release();
  assert.equal((await slowRead).value, 'old', 'A itself got what it read');
  const next = await cache.getOrSet(spec({ resource: 'race' }), async () => db);
  assert.equal(next.value, 'new', 'A stored its stale value under the OLD version, which is never read again');
});
