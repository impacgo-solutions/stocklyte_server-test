# PostgreSQL partitioning — audit, decision and runbook (TABLEPARTION.txt)

## Status (2026-11-25)

| Item | Status |
|---|---|
| Read-only audit: TEST + production schemas, sizes, growth, scans, indexes, FKs, functions, ACL/RLS | COMPLETED |
| Query/index review (EXPLAIN ANALYZE on production, read-only) | COMPLETED — ALREADY OPTIMIZED (no index changes needed) |
| `stock_transactions` partitioned **yearly** (RANGE on `created_at`) | COMPLETED — **TEST: 26 tenants, production: 2 tenants** (applied on your instruction) |
| `template` schema | NOT CHANGED — convert after the new API code (provisioning hook) is deployed, see §9 |
| Daily maintenance job (`src/utils/partitionMaintenanceCron.js`) | COMPLETED in code — active once the API is deployed |
| Old tables kept as `<tenant>.stock_transactions_legacy` (rollback) | REQUIRES ATTENTION — drop after an observation period, with approval |
| Every other table | NOT REQUIRED (see §3) |

## 1. What was audited

- **Production** (`stocklyte_production`, PostgreSQL 16.15): 133 MB total, 2 tenants
  + `template` + `public`; 29 distinct table types.
- **TEST** (`stocklyte_test`): 62 MB, 26 tenants, almost no data (not useful for sizing).
- Backend: every query on `stock_transactions`, `audit_log`, `notifications`
  (18 query sites; routes, exports, predictions, keyset pagination, provisioning).
- `pg_stat_statements` is installed on production but **not loaded**
  (`shared_preload_libraries` empty), so it records nothing. Enabling it needs a
  server restart → REQUIRES ATTENTION (your approval). EXPLAIN ANALYZE was used instead.

### Table sizes (production)

| Table | Rows (all tenants) | Size | Growth | Verdict |
|---|---:|---:|---|---|
| `stock_transactions` | 221,711 | 90 MB (56 MB indexes) | ~19,000 / month, steady | **Partitioned (yearly)** |
| `audit_log` | 4,956 | 6.2 MB | ~50 / month (one-off spike Nov) | NOT REQUIRED |
| `transfer_items` | 12,310 | 4.3 MB | ~1,000 / month | NOT REQUIRED (child of transfers, no date filter) |
| `notifications` | 1,622 | 1 MB | small; per-user reads | NOT REQUIRED |
| `stock`, `rack_stock`, `bin_stock` | ~4,000 each | ≤1.5 MB | current-state tables | NOT REQUIRED (no time dimension) |
| products, categories, locations, racks, bins, clusters, admin_users… | < 400 each | < 1 MB | master data | NOT REQUIRED (never partition master data) |
| transfers, product_requests, history tables | < 2,000 | < 1 MB | small | NOT REQUIRED |

No sales / purchase modules exist in StockLyte (checklist items B/C: not applicable).

## 2. Query & index findings (before any partitioning)

EXPLAIN ANALYZE of the 17 real query shapes on production (`impacgo_demo`,
221,677 rows): **every query ≤ 111 ms**, all date-filtered and paged queries use
indexes (`created_at`-led composites from migration 037/038).

The 3,395 sequential scans counted on `stock_transactions` come from:
- unfiltered aggregates (`/transactions/summary` without dates, top products) —
  Redis-cached (§11 of the main report), ~30–110 ms;
- first-page `count(*)` totals without filters (~50 ms);
- the small-table planner choice on other tenants.

No missing index, function-wrapped date predicate or OFFSET problem was found
(every date filter is a plain, parameterized `created_at >= / <` bound).
**ALREADY OPTIMIZED** — no index added, removed or modified.

Pre-existing notes (not changed — they would alter API behaviour):
- `/reports/export/csv` orders by `created_at` only (no `id` tie-break), so rows
  with an identical timestamp can come back in any order.
- Several endpoints allow no date range (full history); fine today, they grow with data.

## 3. Why `stock_transactions`, why yearly

It is the only append-only, time-ordered, continuously growing table, it is
queried mostly by date range, nothing references it by foreign key, and no code
updates or deletes it (verified in all 27 production / 243 TEST database
functions and in `src`). Every insert uses `created_at = now()`.

Benchmarks (local, identical data in a plain and a partitioned table, same
indexes, median of 5, single-process plans — `test/partitionBenchmark.js`):

| Query | 2.5 lakh monthly | 10 lakh monthly | 50 lakh monthly | **50 lakh yearly** |
|---|---|---|---|---|
| Current-month report | 5.7 → 4.0 ms | 13.4 → 5.7 | 184 → 17 | **199 → 31** |
| 1-month raw rows | 10.3 → 8.0 | 19.9 → 12.1 | 221 → 27 | **234 → 52** |
| 90-day top products | 37.8 → 37.5 | 45.6 → 34.6 | 514 → 98 | **584 → 133** |
| 1-year export (ordered) | 260 → 249 | 467 → 408 | 5,215 → 1,276 | **6,280 → 1,873** |
| Predictions 90 days | 4.5 → 6.4 | 8.3 → 9.9 | 87 → 25 | **105 → 28** |
| Lookup by id | 0.3 → 1.9 | 0.3 → 3.6 | 0.3 → 6.4 | **0.3 → 1.3** |
| Warehouse history page 1 | 0.8 → 2.0 | 0.9 → 4.4 | 0.7 → 7.2 | **0.8 → 1.6** |
| Dashboard recent 10 | 0.6 → 1.7 | 0.5 → 3.2 | 0.5 → 5.6 | **0.6 → 1.4** |
| Unfiltered count | 18 → 29 | 70 → 114 | 363 → 578 | 447 → 709 |

- Date-bounded reports, exports and predictions: **3–6× faster at 50 lakh**.
- The cost is planning time per partition on queries without a date bound
  (lookups, history pages). With **monthly** partitions that reaches +5–7 ms at 64
  partitions; with **yearly** partitions it stays at **+0.5–1 ms**.
- At today's production size (2.2 lakh rows) there is **no measurable speed-up**;
  the benefit grows with history. At ~2.3 lakh rows/year, one yearly partition
  ≈ 2.3 lakh rows — monthly partitions would be ~5 MB each (needless overhead).
- Maintenance: vacuum of the current partition 5× cheaper than the whole table;
  removing a period by DETACH takes milliseconds vs a long DELETE (archival is
  NOT automated — see §8).

## 4. Design

| | |
|---|---|
| Strategy | RANGE on `created_at` (timestamptz), **yearly**, UTC boundaries |
| Names | `stock_transactions_YYYY`, plus `stock_transactions_default` |
| Primary key | `(id, created_at)` (PostgreSQL requires the partition key). `id` is still a random UUID from `gen_random_uuid()` and stays unique in practice; lookups by id use the PK on each partition. No FK references this table. |
| Indexes | the same 11 secondary indexes, **same names** as before (on the parent → every partition) + PK = 12 |
| FKs | all 8 outgoing FKs re-created (products, locations ×2, racks ×2, admin_users, product_requests, transfers) |
| Checks, defaults, RLS, owner | copied (production has RLS enabled on tenant tables — kept on parent and partitions) |
| Future partitions | 2 years ahead (2027, 2028 exist) + daily maintenance job |
| DEFAULT partition | safety net only (a clock error can never fail a stock movement); must stay empty; monitored; `stocklyte_move_default_rows()` repairs |

## 5. Pruning verification

- Fixed range (`created_at >= '2026-01-01Z' and < '2026-02-01Z'`): 1 partition planned.
- Rolling ranges with `now()` (predictions, low stock): pruned at executor start
  (`Subplans Removed: 5` on the 50-lakh test); past years never read.
- No date bound: all partitions scanned (expected; same work as before).
- Note: boundaries are UTC; the API always sends UTC instants, so an IST
  calendar range only touches a second partition around 1 January.

## 6. Applied (2026-11-25)

| Database | Tenants converted | Time per tenant | Verification |
|---|---|---|---|
| TEST | 26 / 26 | 112–246 ms | rows & quantity identical, DEFAULT empty, 2 future years; real queries + a rolled-back write OK |
| Production | 2 / 2 (`impacgo_demo` 221,677 rows, `imp_demo_2`) | **3.6 s** / 0.3 s | identical rows & quantity (1,008,062,583); `2025`: 25,023 rows, `2026`: 196,654; DEFAULT 0; 17 real queries OK; rolled-back write landed in `stock_transactions_2026` |

Each tenant was converted in its own transaction (5 s lock-wait limit). During
the copy, new stock movements for that tenant **wait** (they are not rejected);
row counts, total quantity and per-type totals are compared before commit.

Production query times after conversion are in the same range as before (as
predicted by the benchmark at this size), e.g. page 1 0.7→1.6 ms, by-id 2.5→0.2 ms,
30-day summary 12.4→4.3 ms, expiry alerts 71→85 ms (single samples).

## 7. Tests

`test/partition.integration.test.js` (local throwaway DB, real API) — **10/10**:
conversion in one transaction with concurrent writes kept · same index names,
FKs, checks, RLS on every partition · **20 API views identical** after conversion
(all cursor pages, summaries, reports, CSV, expiry FIFO, inventory movement,
predictions, low stock) · pruning · writes land in the current partition ·
maintenance idempotent + DEFAULT safety net + repair + monitoring · tenant
isolation · new tenant from a partitioned template · rollback with rows written
after the conversion.

`npm test`: 36 pass, 0 fail (4 DB suites skipped without their URLs).

## 8. Operations

```sql
select * from public.stocklyte_tx_partition_report();            -- monitoring (partitions, size, default_rows, future)
select public.stocklyte_ensure_tx_partitions('<tenant>');          -- create missing future partitions (idempotent)
select public.stocklyte_move_default_rows('<tenant>');             -- repair if default_rows > 0
```

- The API runs `stocklyte_ensure_tx_partitions` for every tenant daily at 02:15
  (and 30 s after start), under an advisory lock; warnings are logged when
  `default_rows > 0` or no future partition exists. `DISABLE_PARTITION_CRON=true`
  turns it off. Until the new API is deployed, the 2 pre-created years cover
  everything through 31 Dec 2028.
- **Archival / retention: not automated.** Nothing is ever detached or deleted.
  A retention policy (e.g. detach years older than N to an archive) needs your
  approval; historical reports would then need the archive attached.

## 9. Rollback & follow-ups

- **Rollback (per tenant, one transaction):**
  `select public.stocklyte_unpartition_stock_transactions('<tenant>');`
  copies any rows written since the conversion back into
  `stock_transactions_legacy`, verifies counts, and swaps the names back.
- **Legacy tables** (`stock_transactions_legacy`, production ≈ 90 MB) are kept
  for rollback. Drop them after an observation period — **requires approval**:
  `drop table <tenant>.stock_transactions_legacy;`
- **`template`**: still a plain table, so tenants created now get a plain
  `stock_transactions` (works exactly as before). After deploying the API
  (which contains the provisioning hook `matchTemplatePartitioning`), run
  `select public.stocklyte_partition_stock_transactions('template','year');`
  then new tenants are created partitioned automatically; convert any tenant
  created in between with the same function.
- Enable `pg_stat_statements` (restart) for ongoing slow-query visibility — approval needed.

## 10. Files

- `migrations/proposed/040_partition_stock_transactions.sql` — kit functions (convert, ensure, move-default, report, rollback)
- `src/utils/partitionMaintenanceCron.js`, `src/index.js` — daily upkeep
- `src/utils/tenantProvisioning.js` — `matchTemplatePartitioning` (no-op while the template is plain)
- `test/partition.integration.test.js`, `test/partitionBenchmark.js`
- `docs/partitioning/part_build.sql` — benchmark data builder (local only)
