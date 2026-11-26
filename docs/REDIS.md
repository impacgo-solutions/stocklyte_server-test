# Redis caching — architecture, operations and deployment

Redis is an **optional performance layer**. PostgreSQL stays the only source of truth:

- with Redis off or unreachable, every response is identical — reads simply go to the database;
- no write path depends on Redis.

## 1. Architecture

| Piece | File | Role |
|---|---|---|
| Cache service | `src/utils/cache.js` | Connection pool, key builder, cache-aside `getOrSet`, version-based `invalidate`, compression, payload cap, stampede protection, circuit breaker, metrics |
| Express glue | `src/middleware/cache.js` | `invalidateOnWrite(groups)` (router-level) and `cachedValue` / `respondCached` (route handlers) |
| Subscription check | `src/utils/subscription.js` | Cached per tenant (60 s); `invalidateSubscription()` |
| Monitoring | `GET /api/v1/admin/cache/stats` (super admin) | Per-process counters and Redis memory |

**Request flow (cache-aside):**
1. `authenticate`, then `checkSubscription`, then role checks: all run before any cache read.
2. The route handler computes the key: tenant + group + version + resource + warehouse scope + a hash of the parameters.
3. **Hit:** the response is decoded and returned.
4. **Miss:** the PostgreSQL query runs, then the result is stored with a jittered TTL.

### Keys

`stocklyte:{tenant}:{group}:v{version}:{resource}:{scope}:{paramsHash}`

- **Tenant:** always the tenant's schema name, validated against the schema-name pattern; `_platform` is used for super-admin data.
- **Scope:** the caller's warehouse for managers/staff, `all` for admins/viewers.
- **Parameters:** every query parameter, serialized with sorted keys and empty values dropped, then SHA-1-hashed (16 hex characters).
- Keys never contain tokens, passwords or personal data.

### Cached endpoints

Only data that is read often and changes rarely, or where a few seconds of staleness is acceptable.

| Group | Endpoints | TTL | Invalidated by |
|---|---|---|---|
| `subscription` | per-request subscription check | 60 s | super-admin suspend / reactivate / extend-trial / subscription edit; trial-expiry cron; auto-expire |
| `catalog` | `GET /categories` (unpaged) | 15 min | category create / update / delete |
| `locations` | `GET /locations`, `/clusters`, `/cluster-relationships` (unpaged) | 10 min | location / cluster / cluster-relationship writes |
| `inventory` | `/reports/summary` (30 s); `/transactions/summary`, `/transfers/reports/summary`, `/product-requests/reports/summary`, `/reports/by-location`, `/by-category`, `/stock-movement`, `/inventory-movement/summary` (2 min); `/predictions/summary` (5 min) | as listed | any successful write under `/stock`, `/products`, `/transfers`, `/product-requests`, `/categories`, `/locations`, `/clusters` |
| `platform` | `/admin/dashboard/stats` | 60 s | company create, signup, admin create, subscription changes |

**Never cached (deliberately):**
- live stock;
- product lists and details (they carry stock quantities);
- all transaction, transfer, request, audit and notification lists;
- cursor-paginated pages;
- team and login data;
- every write.

### Invalidation

- **Mechanism:** a per-tenant, per-group version counter, `stocklyte:{tenant}:ver:{group}`.
  - Invalidating runs `INCR`, which costs O(1).
  - There's no `KEYS`, `SCAN`, `FLUSHDB` or `FLUSHALL`.
  - Old entries are never read again and expire through their TTL.
- **Timing:** `invalidateOnWrite` runs after a successful write (status < 400) and before the response is sent.
  - The database transaction has already committed by then.
  - A failed or rolled-back write invalidates nothing.
  - A client that reads right after its own write never gets the pre-write value.
- **Concurrent updates:** a slow reader that misses, reads old data, and finishes after a write stores that old value under the **old** version, which is never read again. Stale values therefore can't be reintroduced (unit-tested).
- **LRU eviction of a version counter:** the counter restarts from a fresh time-based token, not from 0, so entries from before the eviction never become readable again (unit-tested).
- **Bulk operations** (for example `POST /stock/in/batch`) invalidate once per request.

### Performance and safety features

| Feature | Behaviour |
|---|---|
| Stampede protection | Identical concurrent misses in one process share one query. For the expensive endpoints, a short Redis lock (`SET NX PX 5000`) makes other instances wait up to 0.6 s for the first result, then compute anyway. A lock can never block for long. |
| TTL jitter | ±10% on every entry, so entries don't expire in sync. |
| Cache-penetration guard | Empty / not-found results are cached for at most `REDIS_NEGATIVE_TTL` (30 s). |
| Compression | Payloads of `REDIS_COMPRESS_MIN_BYTES` (16 KB) or more are gzip-compressed, only when that is smaller. |
| Payload cap | Results over `REDIS_MAX_PAYLOAD_BYTES` (1 MB) are never cached. |
| Fail fast | 2 s connect timeout, 250 ms command timeout, 1 retry, no offline queue. |
| Circuit breaker | After an error, Redis is skipped for `REDIS_BREAKER_MS` (30 s). Requests carry no added latency while Redis is down, and caching resumes automatically. |
| Connection pool | `REDIS_POOL_SIZE` connections per API process (default 1; 4 measured no faster), used round-robin and capped by `REDIS_MAX_CONNECTIONS`. Each connection also pipelines. |

## 2. Configuration (environment only; never commit credentials)

| Variable | Default | Meaning |
|---|---|---|
| `REDIS_ENABLED` | (on if a host / URL is set) | `false` turns caching off without removing config |
| `REDIS_URL` or `REDIS_HOST`/`REDIS_PORT`/`REDIS_PASSWORD`/`REDIS_DB` | – | Connection (`rediss://` for TLS) |
| `REDIS_DEFAULT_TTL` | 300 | TTL (s) when an endpoint sets none |
| `REDIS_POOL_SIZE` / `REDIS_MAX_CONNECTIONS` | 1 / 50 | Connections per process / hard cap |
| `REDIS_CONNECT_TIMEOUT_MS` / `REDIS_COMMAND_TIMEOUT_MS` | 2000 / 250 | Fail-fast timeouts |
| `REDIS_BREAKER_MS` | 30000 | Skip-Redis window after an error |
| `REDIS_COMPRESS_MIN_BYTES` / `REDIS_MAX_PAYLOAD_BYTES` / `REDIS_NEGATIVE_TTL` | 16384 / 1048576 / 30 | See above |
| `CACHE_DISABLED` | false | Alias kill switch |

## 3. Local development

1. Start Redis: double-click `C:\Users\impac\stocklyte-redis\start-redis.cmd` in File Explorer and keep the window open. This is portable Redis 8.10.3 on 127.0.0.1:6379, with no persistence and a 256 MB LRU cap. See the `README.md` in that folder.
   - The build lives in `server\`. Don't put it under a folder named `bin`: its MSYS2 runtime then can't find `redis.conf`.
2. `.env` already contains `REDIS_ENABLED=true`, `REDIS_HOST=127.0.0.1` and `REDIS_PORT=6379`.
3. Run `npm run dev`. Any cached response carries an `X-Cache: HIT | MISS | BYPASS` header.

## 4. Monitoring

- **API metrics:** `GET /api/v1/admin/cache/stats` (super-admin token). It returns:
  - hits, misses, `hit_ratio`, bypasses (Redis off or down);
  - errors, `breaker_open`, invalidations;
  - coalesced misses, lock waits;
  - `avg_hit_ms`, `avg_miss_ms`, `slowMisses` (over 1 s);
  - compressed and too-large counts;
  - `redis_used_memory`, pool size, TTL settings.

  The counters are per API process, since its start.
- **Redis itself:**
  - `redis-cli info memory`: `used_memory_human`, `evicted_keys`;
  - `redis-cli info stats`: `keyspace_hits`, `keyspace_misses`, `expired_keys`;
  - `redis-cli slowlog get 10`;
  - `redis-cli --latency`;
  - `redis-cli --scan --pattern "stocklyte:<tenant>:*" | head` (inspection only — never use `KEYS` in production).
- **Alerting suggestions:**
  - `breaker_open` true, or `errors` rising: Redis is unreachable.
  - Hit ratio below 0.5 under steady traffic.
  - `evicted_keys` rising: raise `maxmemory`.
  - `slowMisses` rising: database pressure.

## 5. Benchmark (local only)

```
BENCH_DATABASE_URL=postgres://postgres@localhost:55432/stocklyte_pagtest \
BENCH_PGDATA=<local cluster data dir> REDIS_HOST=127.0.0.1 REDIS_PORT=6379 \
BENCH_OUT=docs/benchmarks/redis-local.md node test/cacheBenchmark.js
```

It compares Redis off and on at 1,000 / 10,000 / 1,00,000 products and reports:
- P50 / P95 / P99 latency and throughput;
- PostgreSQL statements and execution time (`pg_stat_statements`);
- PostgreSQL and API CPU;
- hit ratio and Redis memory.

## 6. Production deployment (requires explicit approval — NOT done)

1. **Provision Redis:**
   - Use a managed Redis (or a dedicated Linux Redis 7+) in the same network as the API, with auth and TLS where possible.
   - Set `maxmemory` with `allkeys-lru` (every StockLyte key has a TTL).
   - No persistence is needed.
2. **Set environment variables** on the API host: `REDIS_ENABLED=true` and `REDIS_URL=rediss://:<password>@<host>:6379/0` (from your secret store).
3. **Deploy the backend build.** No database migration is needed for caching.
4. **Verify:**
   - `GET /admin/cache/stats` shows `connected: true`.
   - Repeated dashboard loads show `X-Cache: HIT`.
   - After a stock-in, the dashboard shows `MISS` with the new totals.
5. **Rollback:** set `REDIS_ENABLED=false` (or unset the URL) and restart. Responses are identical without Redis.
6. **Multiple API instances:** all must point at the same Redis, so invalidations reach every instance. Per-process stampede coalescing plus the Redis lock cover multi-instance misses.

## 7. Known limitations

- **Invalidation during a Redis outage.** A write that succeeds while Redis is unreachable can't bump the version. An entry cached before the outage can then be served until its TTL ends: at most 30 s for the dashboard, 2–5 min for reports, 10–15 min for master data.
  - Master-data writes are rare.
  - Live inventory views are never cached.
  - A transactional outbox would close this gap, at the cost of a new table; not added.
- **The subscription cache** means a suspension made by direct SQL, outside the API, applies within 60 s. Suspensions made through the API apply immediately.
- **Single Redis node only.** Each cached read is one round trip: a Lua script reads the group version and the entry together. The script builds the entry key internally, so it isn't Redis-Cluster slot-safe.
  - Use a single node, or a primary with replicas.
  - If a server rejects scripts, the service automatically falls back to two GETs per read.
- **Idempotency keys** (`src/middleware/idempotency.js`) are still an in-process `Map`. With several API instances, a retried request could reach a different instance. Moving them to Redis is a possible follow-up.
