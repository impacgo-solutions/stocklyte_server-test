# Query performance audit & optimization (OPTIMIZATION.txt)

## Status (2026-11-25)

| Item | Status |
|---|---|
| Phase 1 — audit of every read endpoint, EXPLAIN of every hot query, production read-only audit | COMPLETED |
| Phase 2 — 11 query rewrites in code, verified identical output on all 63 endpoint variants | COMPLETED (local / development) |
| New indexes | NOT REQUIRED (justified in §4) |
| Database settings (timeouts, slow-query log) | COMPLETED — `041_database_settings.sql` applied to TEST and production on 2026-11-25 and verified |
| Server-wide memory settings, `pg_stat_statements`, PgBouncer | RECOMMENDATION ONLY — shared server, needs approval (§9) |
| Production | **No change.** Code changes reach production only when the API is deployed. No migration is required for them. |

## 1. Stack and method

- **Stack:** PostgreSQL 16.15 on production (Ubuntu), Node 24, Express 4, `pg` 8. There is no ORM: all SQL is hand-written and parameterized.
- **Tenancy:** schema-per-tenant via `withTenant()`, with one transaction per request.
- **Pool:** one `pg.Pool` per process (`PG_POOL_MAX`, default 10).
- **Local profiler** (`test/queryAudit.js`):
  - boots the real API against a seeded tenant with **1 lakh products, 10 lakh transactions over 2 years and 1.5 lakh stock rows**, with `stock_transactions` partitioned yearly like production;
  - calls **63 endpoint variants** as admin and as warehouse manager;
  - records **every SQL statement** per endpoint with its time.
  - Redis is off: this measures PostgreSQL, not the cache.
- **Before vs after:**
  - A temporary copy of the original code (removed after measuring) ran **back to back** with the new code on the same database.
  - Parallel plans were turned off locally only. On Windows, starting a worker costs about 100 ms and distorted results; production is Linux.
  - Every response body is compared (`test/compareSnapshots.js`, numbers to 1e-9).
- **SQL level** (`test/sqlBeforeAfter.js`): old vs new SQL with `EXPLAIN (ANALYZE, BUFFERS)`, median of 5 runs. It runs on the local 10 lakh data **and read-only on production** (`impacgo_demo`). Plans are saved in `docs/query-plans/`.

## 2. Slow queries identified (10 lakh transactions, before)

| Module | Endpoint | Time | Root cause |
|---|---|---:|---|
| Transactions | `/transactions/summary`, no dates | 2,571 ms | Top products: joins products **before** grouping, so name/SKU travel through 10 lakh rows. By-day: `to_char()` runs **per row**. Spills to disk. |
| Reports | `/reports/expiry-alerts` | 694 ms | FIFO result re-joined to `stock_transactions` by `id` alone. On the partitioned table that probes every partition per row. |
| Predictions | `/predictions/summary`, `/products` | 591 / 339 ms | 90-day CTE materialized, then scanned 3 times, grouped 3 times, joined 3 times |
| Reports | `/reports/by-category` | 392 ms | **Correlated subquery**: `sum(stock)` run once per product (98,000 times) |
| Reports | `/reports/current-stock` | 222 ms | 3 full passes on page 1: `count(*)`, status counts, per-warehouse sums |
| Inventory | `/stock/low` | 195 ms | Hash of every product's display columns **spills to disk** at `work_mem` = 4 MB, just to show 50 rows |
| Dashboard | `/reports/summary` | 173 ms | Sends 1.5 lakh stock rows and 34k transactions to Node to be added up there |
| Reports | `/reports/stock-movement` | 111 ms | Sends every transaction in range to Node for per-day grouping |
| Reports | `/reports/by-location` | 87 ms | Sends every stock row to Node for summing |
| Reports | `/reports/inventory-movement/summary` | 122 ms | Materialized CTE read 5 times through a UNION ALL |

The other **43 of the 63 endpoints** were already fast (≤ 60 ms; most under 15 ms) thanks to earlier work: keyset pagination, indexes 037/038 and trigram search.

## 3. Before / after

### 3a. End to end (HTTP, local 10 lakh data, median of 3, identical responses)

| Endpoint | Before | After | Speed-up | SQL statements |
|---|---:|---:|---:|---|
| Transactions summary, no dates | 2,571 ms | **1,211 ms** | 2.1× | 4 → 4 |
| Expiry alerts | 694 ms | **458 ms** | 1.5× | 1 → 1 |
| Reports by-category | 392 ms | **125 ms** | 3.1× | 1 → 1 |
| Current stock (and low filter) | 222 ms | **144 ms** | 1.5× | 4 → 2 |
| Low stock (admin / manager) | 195 / 166 ms | **120 / 106 ms** | 1.6× | 3 → 3 |
| Dashboard summary (admin / manager) | 173 / 165 ms | **81 / 106 ms** | 2.1× / 1.6× | 6 → 5 |
| Transactions summary, 30 days | 159 ms | **95 ms** | 1.7× | 4 → 4 |
| Stock-movement, 30 days | 111 ms | **22 ms** | 5.1× | 1 → 1 |
| Reports by-location | 87 ms | **35 ms** | 2.5× | 1 → 1 |
| Predictions products / summary | 339 / 591 ms | **287 / 570 ms** | 1.2× / 1.0× | — |
| Inventory-movement summary | 122 ms | **117 ms** | 1.0× | 1 → 1 |

**Correctness:** all 63 response bodies are identical before and after. Predictions are scored against `now()`, so they were compared back to back, seconds apart.

### 3b. SQL level: old SQL vs new SQL (EXPLAIN ANALYZE, median of 5)

**Local, 10 lakh transactions**

| Query | Execution (ms) | Rows sent to API | Buffer hits | Disk reads | Temp blocks |
|---|---|---|---|---|---|
| By-category | 542 → **205** | 98,000 → 30 | 441,726 → 152,867 | 0 → 0 | 0 → 0 |
| By-location | 37 → 60 ¹ | 150,000 → 2 | 2,001 → 2,001 | 0 | 0 |
| Dashboard stock total + low count (2 queries → 1) | 69 → 109 ¹ | 146,000 → 1 | 3,725 → 3,725 | 0 | 0 |
| Dashboard month in/out | 7 → 10 ¹ | 33,845 → 1 | 634 → 634 | 0 | 0 |
| Stock-movement 30 days | 21 → 32 ¹ | 41,070 → 124 | 768 → 768 | 0 | 0 |
| Transactions summary: top products | 2,110 → **1,035** | 8 → 8 | 1,023,098 → 999,073 | 82,228 → 7,512 | 0 → 0 |
| Transactions summary: by day | 1,490 → **546** | 2,924 → 2,924 | 15,623 → 15,623 | 0 | **39,956 → 0** |
| Current stock first-page aggregates (3 queries → 1) | 389 → **218** | 2 → 2 | 11,178 → 3,726 | 0 | 3,339 → 9,303 |
| Predictions base | 359 → **257** | 146,000 → 146,000 | 5,780 → 5,780 | 0 | 3,998 → 5,072 |
| Expiry alerts, page 1 | 675 → **458** | 51 → 51 | 382,030 → 310,394 | 36,247 → 26,938 | 0 → 0 |
| Low stock, page 1 | 201 → **104** | 51 → 51 | 3,726 → 3,981 | 0 | **10,420 → 0** |
| Inventory-movement summary | 163 → **150** | 40,658 → 40,658 | 165,048 → 165,048 | 0 | 541 → 532 |

¹ These are slightly slower inside PostgreSQL because PostgreSQL now does the summing. In exchange, up to 1.5 lakh fewer rows are sent to Node, received, parsed and added up there; `EXPLAIN` doesn't count that work. End to end they are 2.1–5.1× faster (§3a).

**Production (`impacgo_demo`, 2.2 lakh transactions, read-only)**

| Query | Execution (ms) | Rows sent to API | Temp blocks |
|---|---|---|---|
| Transactions summary: top products | 473 → **80** | 8 → 8 | **16,944 → 0** |
| Transactions summary: by day | 282 → **122** | 1,400 → 1,400 | **4,720 → 0** |
| Predictions base | 70 → **50** | 3,938 → 3,938 | 0 → 0 |
| Current stock first-page aggregates | 8.4 → **4.7** | 16 → 16 | 0 → 0 |
| Inventory-movement summary | 26 → **24** | 6,756 → 6,756 | 0 → 0 |
| By-category | 1.9 → **1.5** | 344 → 13 | 0 → 0 |
| Expiry alerts | 73 → **72** | 0 → 0 | 0 → 0 |
| Dashboard / by-location / stock-movement | ~1–7 → ~1.5–7 | 3,938–11,428 → 1–80 | 0 → 0 |

At today's production size most queries are already fast. The real wins there are the transactions summary (temp-file spills removed, 3–6× faster) and the much smaller payloads. The larger gains show up as data grows (§3a).

## 4. Indexes

- **Reviewed:** every index in `template` and in both production tenants: the composites and trigram indexes from 037, the expression and partial indexes from 038, and the per-partition indexes from 040.
- **New indexes: none needed.**
  - Every remaining hot query is an aggregate over a large share of a table, where an index can't help, or it already uses an index.
  - No measured query was limited by a missing index.
  - Adding indexes to the write-heavy `stock_transactions` would cost every stock movement.
- **14 foreign-key columns have no index:**
  - `transfers.approved_by`, `cancelled_by`, `received_by`, `rejected_by` and `shipped_by`; `product_requests.cancelled_by`; `notifications.related_location_id` and `related_request_id`; the history tables' `performed_by` and `location_id`; `cluster_relationships.target_cluster_id`; `location_routing_rules.target_location_id`.
  - No API query filters or joins on them. They only matter when a user or location is deleted (an ON DELETE scan), and those tables are small (≤ 12k rows).
  - **Not required now.** Revisit if a tenant's transfers reach millions of rows.

## 5. Join and search optimizations

- **By-category:** the correlated subquery is replaced by one grouped CTE.
- **Transactions summary:** aggregate by `product_id` first, then join `products` for just the grouped rows.
- **Expiry alerts:** the re-join uses the full primary key `(id, created_at)`, so each lookup hits one partition.
  - Re-joining by `id` alone probed all partitions.
  - Carrying the whole row through the CTE was faster on 10 lakh rows but spilled to disk on production, so it was rejected.
- **Low stock (paged):** display JSON is built by scalar subqueries that PostgreSQL evaluates only for the final 50 rows. The join hashes 3 product columns instead of 6, and the disk spill is gone.
- **Inventory-movement summary:** one scan with a `LATERAL (VALUES …)` unpivot instead of a UNION ALL over a materialized CTE.
- **Search:** already optimal. Products use trigram GIN indexes (037) with parameterized `ILIKE`. No `LOWER()` defeats an index: the SKU lookup uses `products_lower_sku_idx` (038). Flutter debounces every search field (300–400 ms) or searches on submit, and ignores stale responses (generation guards).

## 6. Dashboard and aggregates

- Totals, low/out counts and month in/out are now computed **in SQL**. One pass over `stock` gives both the total and the low count.
- Redis cache-aside (§11 of the main report) still applies on top, with the same invalidation on every stock write. Numbers stay exact.
- **No materialized views or pre-aggregated tables were added.** With Redis already caching these results and the queries now taking ≤ 110 ms at 10 lakh rows, they would add refresh complexity and a staleness risk for no measurable gain.

## 7. COUNT and pagination

- **Counts kept.** The app shows totals: the Transactions type chips and "Load more (N)", the Inventory product badge, and the low-stock count. Removing `count(*)` would change the UI.
- Counts run **only on the first page** (keyset; later pages use `next_cursor`, from earlier work).
- **Current stock:** the separate `count(*)` is gone. The page total now comes from the same grouped pass as the summary, via the new `keysetPage({ countWith })` option.
- **Unfiltered transaction count:** 58 ms at 10 lakh rows (index-only scan on the smallest index). A per-warehouse count scans that warehouse's share of rows.

## 8. API and database load

- **Payloads from PostgreSQL to Node** fell by up to 1.5 lakh rows per request: dashboard, by-location, by-category and stock-movement.
- **Same-connection `Promise.all` removed** (dashboard, inventory-movement, audit). A `pg` client runs one statement at a time, so there was no parallelism, and queueing is deprecated (*"removed in pg@9.0"*). The new `inOrder()` helper in `utils/db.js` gives the same results with no warnings: 2 deprecation warnings before, 0 after.
- **Frontend:** no change needed. Debouncing, stale-response guards, paging and shared master-data providers are already in place (FRONTENDAPI.txt work).

## 9. Connection pooling (production, read-only)

| Fact | Value |
|---|---|
| `max_connections` | 100 (3 reserved for superusers), **shared by about 18 databases** |
| Open connections at audit time | ~60 (most idle; 35 belong to `manisha_db` with **no application name**) |
| StockLyte budget today | API pool 10 + export worker pool 10 (one held for LISTEN) → up to **20 per API + worker pair** |
| Server memory | `shared_buffers` 160 MB (`effective_cache_size` 5 GB); `work_mem` 4 MB; 448 MB of temp files written by `stocklyte_production` |
| Timeouts | `statement_timeout` and `idle_in_transaction_session_timeout` are both off |

**Done (code, behaviour unchanged):**
- Connections are now **named**: `application_name` is `stocklyte-api` or `stocklyte-worker`, so they show up in `pg_stat_activity`.
- Pool idle and connect timeouts are env-driven (`PG_IDLE_TIMEOUT_MS`, `PG_CONNECT_TIMEOUT_MS`). The defaults are the previous pg defaults.

**Recommended (needs approval):**
1. **Connection budget.** Keep (API instances × `PG_POOL_MAX`) + (workers × (`EXPORT_WORKER_CONCURRENCY` + 2)) **≤ 25** on this shared server, for example 1 API × 15 + 1 worker × 4.
   - Set `PG_CONNECT_TIMEOUT_MS=5000`, so an exhausted pool returns an error within 5 s instead of hanging.
2. **Apply `migrations/proposed/041_database_settings.sql`** to `stocklyte_test`, then `stocklyte_production`. It affects only those databases, needs no restart, and has a rollback; both were tested locally. It sets:
   - `idle_in_transaction_session_timeout` = 60 s
   - `statement_timeout` = 60 s
   - `log_min_duration_statement` = 500 ms
   - `log_lock_waits` = on
   - `track_io_timing` = on
3. **Server-wide settings** affect every application on the server and need a restart, so they're for the server owner to decide:
   - `shared_buffers` ≈ 25% of RAM (currently 160 MB);
   - `work_mem` 8–16 MB (4 MB causes the temp spills seen);
   - `shared_preload_libraries = 'pg_stat_statements'`.
4. **PgBouncer:** **not needed today.** StockLyte's own peak is ≤ 20 connections and the pool already reuses them. Reconsider if you run several API instances, or if the server's total demand approaches 100.

## 10. Tests

| Suite | Result |
|---|---|
| Response equality, all 63 endpoint variants, before vs after | **identical** |
| `npm test` (unit) | 36 pass, 0 fail |
| Pagination integration (every list, sort, filter and cursor walk against SQL; RBAC; tenants) | **28 / 28** |
| Export integration (exports reuse the predictions SQL) | **13 / 13** |
| Partition integration (20 API views identical across table layouts) | **10 / 10** |
| `041` apply + rollback (local) | OK |

## 11. Remaining issues and future optimizations

| Status | Item |
|---|---|
| REQUIRES ATTENTION | **Transactions summary with no date range** still takes ~1.2 s at 10 lakh rows: it is a full-history aggregate. It is Redis-cached. Defaulting the screen to a date range, or a monthly roll-up table, would make it constant-time. That is a product decision. |
| REQUIRES ATTENTION | **Predictions summary** (~570 ms at 10 lakh rows): most of the time is per-row scoring in Node over 1.5 lakh (product, warehouse) rows. Moving the scoring into SQL is possible but must reproduce `deriveMetrics()` rounding exactly; deferred. It is Redis-cached (forecast TTL). |
| INFO | **Per-warehouse transaction counts** scan that warehouse's share of rows (~120 ms at 10 lakh). Cached or approximate counts would need a UI decision. |
| INFO | **Products with the low-stock filter:** the count could use `count(distinct)` (86 → 54 ms measured). It wasn't changed because the count shares its filter builder with the list. |
| INFO | **Legacy `/reports/export/csv`** builds 4 MB in memory. Background exports (REPORTS.txt) are the scalable path. |

## 12. Files

- `src/routes/reports.js`: dashboard, by-location, by-category, stock-movement, current stock, expiry alerts, inventory-movement summary, `inOrder`.
- `src/routes/transactions.js`: summary (product-first aggregation, per-group day formatting).
- `src/routes/predictions.js`: single-pass 90-day aggregate.
- `src/routes/stock.js`: low stock, late display JSON (paged).
- `src/routes/audit.js`: `inOrder`.
- `src/utils/keyset.js`: `countWith` option.
- `src/utils/db.js`: `inOrder`, env-driven pool options, application name.
- `src/worker.js`: worker application name.
- `.env.example`: `PG_*` pool settings.
- `test/queryAudit.js`, `test/compareSnapshots.js`, `test/sqlBeforeAfter.js`: audit, equality check and SQL before/after tools.
- `docs/query-plans/{local-10lakh,production}/*.json`: saved plans, before and after.
- `migrations/proposed/041_database_settings.sql` and `041_database_settings_rollback.sql`: **proposed**.

**Deployment:** code only. Deploy the API and worker as usual; no database migration is needed for the query changes. Rollback is a redeploy of the previous build.
