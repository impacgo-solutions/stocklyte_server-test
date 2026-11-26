'use strict';
// Redis cache service — an OPTIONAL performance layer. PostgreSQL stays the
// source of truth; with no REDIS_URL / REDIS_HOST configured, or while Redis
// is unreachable, every call simply runs the database query (identical
// responses, no errors). See docs in REDIS section of the implementation report.
//
// Keys (lowercase, tenant- and scope-aware, never contain tokens/passwords):
//   stocklyte:{tenant}:{group}:v{version}:{resource}:{scope}:{paramsHash}
// Invalidation is per tenant + group by bumping a version counter
//   stocklyte:{tenant}:ver:{group}
// (O(1) INCR — no KEYS / SCAN / FLUSH). Old entries are simply never read
// again and expire by TTL. Every key, including version counters, has a TTL.
const crypto = require('crypto');
const zlib = require('zlib');
const Redis = require('ioredis');
const { SCHEMA_NAME_RE } = require('./db');

const PREFIX = 'stocklyte';
const PLATFORM = '_platform'; // super-admin (cross-tenant) data
const VERSION_TTL_S = 30 * 24 * 3600;
const BREAKER_MS = Number(process.env.REDIS_BREAKER_MS) || 30000;
const LOCK_MS = 5000;
// Payloads above this are gzip-compressed in Redis (only when that is
// smaller); payloads above the cap are not cached at all (served from the DB).
const COMPRESS_MIN_BYTES = Number(process.env.REDIS_COMPRESS_MIN_BYTES) || 16 * 1024;
const MAX_PAYLOAD_BYTES = Number(process.env.REDIS_MAX_PAYLOAD_BYTES) || 1024 * 1024;
// Empty / not-found results are cached only briefly (cache-penetration guard:
// repeated lookups of something that does not exist don't all hit the DB,
// yet a record created right after is visible quickly even without a write
// hook).
const NEGATIVE_TTL_S = Number(process.env.REDIS_NEGATIVE_TTL) || 30;
const DEFAULT_TTL_S = Number(process.env.REDIS_DEFAULT_TTL) || 300;
const GZ = 'gz:'; // marker prefix for compressed payloads

// TTLs (seconds) per data group — chosen from how often each changes.
const TTL = {
  subscription: 60,    // tenant subscription status, read on EVERY request
  catalog: 900,        // categories (dropdowns)
  locations: 600,      // warehouses, clusters, cluster relationships
  dashboard: 30,       // dashboard summary cards
  report: 120,         // report summaries with identical parameters
  forecast: 300,       // prediction summary (90-day averages)
  platform: 60,        // super-admin dashboard stats
};

const metrics = {
  hits: 0, misses: 0, bypass: 0, sets: 0, errors: 0, invalidations: 0,
  coalesced: 0, lockWaits: 0, compressed: 0, tooLarge: 0, slowMisses: 0, missMsTotal: 0, hitMsTotal: 0,
  breakerTrips: 0, lastError: null,
};

let clients = []; // connection pool (round-robin); ioredis also pipelines per connection
let rr = 0;
let injected = null; // test client
let downUntil = 0;
let lastLog = 0;
const inflight = new Map(); // per-process single-flight for identical misses

// Enabled when REDIS_ENABLED is not 'false', a Redis URL / host is set, and the
// CACHE_DISABLED kill switch is off.
function configured() {
  if (process.env.REDIS_ENABLED === 'false' || process.env.CACHE_DISABLED === 'true') return false;
  return Boolean(process.env.REDIS_URL || process.env.REDIS_HOST) || Boolean(injected);
}

function poolSize() {
  const max = Math.max(1, Number(process.env.REDIS_MAX_CONNECTIONS) || 50);
  // Default 1: measured locally, 4 connections gave no gain over 1 — the API
  // process saturates first and one ioredis connection pipelines all commands.
  return Math.min(Math.max(1, Number(process.env.REDIS_POOL_SIZE) || 1), max);
}

function logError(err) {
  metrics.errors++;
  metrics.lastError = new Date().toISOString();
  // Never log the connection string / password; throttle to 1 line / 30 s.
  if (Date.now() - lastLog > 30000) {
    lastLog = Date.now();
    console.error('[cache] redis unavailable, falling back to PostgreSQL:', err && err.code ? err.code : (err && err.message ? err.message.split('\n')[0] : 'error'));
  }
}

function newConnection() {
  const opts = {
    // Fail fast: a slow or dead Redis must never slow the API down.
    connectTimeout: Number(process.env.REDIS_CONNECT_TIMEOUT_MS) || 2000,
    commandTimeout: Number(process.env.REDIS_COMMAND_TIMEOUT_MS) || 250,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    lazyConnect: false,
    retryStrategy: (times) => Math.min(times * 500, 10000), // reconnect in the background
  };
  const c = process.env.REDIS_URL
    ? new Redis(process.env.REDIS_URL, opts)
    : new Redis({
      ...opts,
      host: process.env.REDIS_HOST,
      port: Number(process.env.REDIS_PORT) || 6379,
      password: process.env.REDIS_PASSWORD || undefined,
      db: Number(process.env.REDIS_DB) || 0,
    });
  c.on('error', logError);
  return c;
}

// One shared pool per process (created on first use, reused for every request).
function getClient() {
  if (!configured()) return null;
  if (injected) return injected;
  if (clients.length === 0) clients = Array.from({ length: poolSize() }, newConnection);
  const ready = clients.filter((c) => c.status === 'ready');
  if (ready.length === 0) return clients[0];
  rr = (rr + 1) % ready.length;
  return ready[rr];
}

// For tests: inject a client (e.g. ioredis-mock); optionally reset the breaker.
function _setClient(c, { resetBreaker = false } = {}) {
  injected = c;
  if (resetBreaker) downUntil = 0;
  inflight.clear();
}

function available() {
  const c = getClient();
  return Boolean(c) && c.status === 'ready' && Date.now() >= downUntil;
}

function encode(value) {
  const json = JSON.stringify(value);
  if (json.length < COMPRESS_MIN_BYTES) return json;
  const gz = zlib.gzipSync(json, { level: 1 }); // fast; only kept when it saves space
  return gz.length < json.length ? GZ + gz.toString('base64') : json;
}

function decode(raw) {
  if (raw.startsWith(GZ)) return JSON.parse(zlib.gunzipSync(Buffer.from(raw.slice(GZ.length), 'base64')).toString('utf8'));
  return JSON.parse(raw);
}

const isEmpty = (v) => v === null || (Array.isArray(v) && v.length === 0);

// Version token of a tenant + group. When missing (first use, or evicted by
// LRU) it is initialised to a fresh random-ish number, never to a value an
// older generation of entries could have used — so an evicted counter can
// never make pre-eviction entries readable again.
async function getVersion(c, tenant, group) {
  const k = versionKey(tenant, group);
  const v = await c.get(k);
  if (v !== null) return v;
  const init = String(Date.now() * 1000 + Math.floor(Math.random() * 1000));
  await c.set(k, init, 'EX', VERSION_TTL_S, 'NX');
  return (await c.get(k)) || init;
}

// One round trip per cached read: a Lua script reads (or initialises) the
// group's version token and the entry for that version together, instead of
// two dependent GETs. Single-node Redis (the entry key is derived inside the
// script, so this is not Redis-Cluster-slot safe — documented in docs/REDIS.md).
const READ_LUA = `
local v = redis.call('GET', KEYS[1])
if not v then
  redis.call('SET', KEYS[1], ARGV[3], 'EX', ARGV[4], 'NX')
  v = redis.call('GET', KEYS[1])
end
return { v, redis.call('GET', ARGV[1] .. v .. ARGV[2]) }`;
let luaUnsupported = false;

async function readVersionAndValue(c, tenant, group, resource, scope, params) {
  const vk = versionKey(tenant, group);
  const probe = cacheKey({ tenant, group, version: '#', resource, scope, params });
  const [prefix, suffix] = probe.split(':v#');
  if (!luaUnsupported) {
    try {
      if (typeof c.stocklyteRead !== 'function') c.defineCommand('stocklyteRead', { numberOfKeys: 1, lua: READ_LUA });
      const init = String(Date.now() * 1000 + Math.floor(Math.random() * 1000));
      const [version, raw] = await c.stocklyteRead(vk, `${prefix}:v`, suffix, init, VERSION_TTL_S);
      // Lua nil comes back as null from Redis (false from some clients/mocks).
      return { version: String(version), raw: typeof raw === 'string' ? raw : null };
    } catch (err) {
      if (!/unknown command|NOSCRIPT|not supported|ERR.*(script|lua)/i.test(String(err && err.message))) throw err;
      luaUnsupported = true; // e.g. a proxy without scripting: fall back to two GETs
    }
  }
  const version = await getVersion(c, tenant, group);
  return { version, raw: await c.get(cacheKey({ tenant, group, version, resource, scope, params })) };
}

function trip(err) {
  logError(err);
  if (Date.now() >= downUntil) metrics.breakerTrips++;
  downUntil = Date.now() + BREAKER_MS;
}

function tenantPart(tenant) {
  if (tenant === PLATFORM) return PLATFORM;
  if (typeof tenant !== 'string' || !SCHEMA_NAME_RE.test(tenant)) {
    throw new Error('cache: invalid tenant');
  }
  return tenant;
}

// Deterministic params serialization: sorted keys, empty values dropped.
function stableParams(params = {}) {
  const out = {};
  for (const k of Object.keys(params).sort()) {
    const v = params[k];
    if (v === undefined || v === null || v === '') continue;
    out[k] = Array.isArray(v) ? v.map(String) : String(v);
  }
  return JSON.stringify(out);
}

function paramsHash(params) {
  return crypto.createHash('sha1').update(stableParams(params)).digest('hex').slice(0, 16);
}

const versionKey = (tenant, group) => `${PREFIX}:${tenantPart(tenant)}:ver:${group}`;

function cacheKey({ tenant, group, version, resource, scope = 'all', params }) {
  const safe = (s) => String(s).toLowerCase().replace(/[^a-z0-9_\-.]/g, '_').slice(0, 64);
  return `${PREFIX}:${tenantPart(tenant)}:${safe(group)}:v${version}:${safe(resource)}:${safe(scope)}:${paramsHash(params)}`;
}

const jitter = (ttlS) => Math.max(1, Math.round(ttlS * 1000 * (0.9 + Math.random() * 0.2))); // ±10 %, ms

/**
 * Cache-aside read. Call ONLY after authentication, tenant selection and
 * authorization have run (route handlers do — middleware order). `compute`
 * runs the normal PostgreSQL query and its result is what gets cached.
 *   group    — invalidation group (bumped by writes, see invalidate())
 *   resource — what is cached (e.g. 'reports.summary')
 *   scope    — authorization scope that changes the result (e.g. the
 *              caller's warehouse, or 'all'); MUST be set when it differs
 *   params   — every query parameter that changes the result
 *   ttl      — seconds
 *   lock     — distributed lock on miss for expensive queries (stampede)
 * Returns { value, status: 'hit' | 'miss' | 'bypass' }.
 */
async function getOrSet({ tenant, group, resource, scope = 'all', params = {}, ttl = DEFAULT_TTL_S, lock = false }, compute) {
  if (!available()) {
    if (configured()) metrics.bypass++;
    return { value: await compute(), status: 'bypass' };
  }
  const c = getClient();
  let key;
  try {
    const t0 = Date.now();
    const { version, raw } = await readVersionAndValue(c, tenant, group, resource, scope, params);
    key = cacheKey({ tenant, group, version, resource, scope, params });
    if (raw !== null) {
      metrics.hits++;
      metrics.hitMsTotal += Date.now() - t0;
      return { value: decode(raw), status: 'hit' };
    }
  } catch (err) {
    trip(err);
    return { value: await compute(), status: 'bypass' };
  }

  // Miss. Identical concurrent misses in this process share one query.
  if (inflight.has(key)) {
    metrics.coalesced++;
    return { value: await inflight.get(key), status: 'miss' };
  }
  const p = (async () => {
    metrics.misses++;
    const t0 = Date.now();
    let haveLock = false;
    if (lock) {
      try {
        haveLock = (await c.set(`${key}:lock`, '1', 'PX', LOCK_MS, 'NX')) === 'OK';
        if (!haveLock) {
          // Another instance is computing it: wait briefly for its result,
          // then compute ourselves anyway (a lock never blocks for long).
          metrics.lockWaits++;
          for (let i = 0; i < 6; i++) {
            await new Promise((r) => setTimeout(r, 100));
            const raw = await c.get(key);
            if (raw !== null) return decode(raw);
          }
        }
      } catch (err) { trip(err); }
    }
    const value = await compute();
    const ms = Date.now() - t0;
    metrics.missMsTotal += ms;
    if (ms > 1000) metrics.slowMisses++;
    if (value !== undefined) {
      try {
        const payload = encode(value);
        if (payload.length > MAX_PAYLOAD_BYTES) {
          metrics.tooLarge++;
        } else {
          await c.set(key, payload, 'PX', jitter(isEmpty(value) ? Math.min(ttl, NEGATIVE_TTL_S) : ttl));
          metrics.sets++;
          if (payload.startsWith(GZ)) metrics.compressed++;
        }
      } catch (err) { trip(err); }
    }
    if (haveLock) c.del(`${key}:lock`).catch(() => {});
    return value;
  })();
  inflight.set(key, p);
  try {
    return { value: await p, status: 'miss' };
  } finally {
    inflight.delete(key);
  }
}

/**
 * Invalidate every cached entry of `groups` for one tenant (O(1) per group).
 * Call only AFTER the PostgreSQL transaction committed. Never throws.
 */
// Wait (bounded) for a connection that is still being ESTABLISHED — e.g. the
// first seconds after process start. A Redis that is down ('reconnecting', or
// the breaker is open) is never waited for, so writes never stall on it.
function waitForFirstConnect(c) {
  if (!['wait', 'connecting', 'connect'].includes(c.status) || Date.now() < downUntil) return Promise.resolve();
  const ms = Number(process.env.REDIS_CONNECT_TIMEOUT_MS) || 2000;
  return new Promise((resolve) => {
    const done = () => { clearTimeout(t); c.removeListener('ready', done); resolve(); };
    const t = setTimeout(done, ms);
    c.once('ready', done);
  });
}

async function invalidate(tenant, groups) {
  if (!configured()) return;
  const c = getClient();
  if (!c) return;
  await waitForFirstConnect(c);
  if (c.status !== 'ready') return; // entries expire by TTL
  // A version token is a large number; INCR keeps it unique per generation.
  try {
    const multi = c.multi();
    for (const g of groups) {
      const k = versionKey(tenant, g);
      multi.incr(k).expire(k, VERSION_TTL_S);
    }
    await multi.exec();
    metrics.invalidations += groups.length;
  } catch (err) {
    trip(err);
  }
}

async function stats() {
  const out = {
    enabled: configured(),
    connected: (injected ? [injected] : clients).some((c) => c.status === 'ready'),
    pool_size: injected ? 1 : clients.length,
    breaker_open: Date.now() < downUntil,
    ...metrics,
    hit_ratio: metrics.hits + metrics.misses ? Number((metrics.hits / (metrics.hits + metrics.misses)).toFixed(3)) : null,
    avg_hit_ms: metrics.hits ? Number((metrics.hitMsTotal / metrics.hits).toFixed(2)) : null,
    avg_miss_ms: metrics.misses ? Number((metrics.missMsTotal / metrics.misses).toFixed(2)) : null,
    ttl_seconds: TTL,
    default_ttl_seconds: DEFAULT_TTL_S,
    negative_ttl_seconds: NEGATIVE_TTL_S,
    compress_min_bytes: COMPRESS_MIN_BYTES,
    max_payload_bytes: MAX_PAYLOAD_BYTES,
  };
  if (available()) {
    try {
      const info = await getClient().info('memory');
      const m = /used_memory_human:(\S+)/.exec(info);
      out.redis_used_memory = m ? m[1] : null;
    } catch (_) { /* optional */ }
  }
  return out;
}

async function close() {
  await Promise.allSettled(clients.map((c) => c.quit()));
  clients = [];
}

module.exports = {
  getOrSet, invalidate, stats, close, cacheKey, versionKey, paramsHash, stableParams,
  TTL, PLATFORM, metrics, _setClient, configured, encode, decode,
};
