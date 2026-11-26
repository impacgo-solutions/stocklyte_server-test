# StockLyte performance standard: audit, gaps and rollout (PERFORMANCE.txt)

## Status (2026-11-25)

| Phase | Status |
|---|---|
| 1. Audit of every backend GET route (56), every tenant-app screen (15 modules) and the superadmin app (code-level, with file/line evidence) | COMPLETED |
| 2. Standardization: shared components added or extended and integrated into the modules that lacked them | COMPLETED (development) |
| 3. Validation: functional, regression, security and performance tests | COMPLETED; results in §6 |
| Production | **No production change in this task.** Everything here is code and ships with the next API and app deploy. No migration is needed. |

Most of the 12 components were built in earlier tasks. This task verified, module by module, that each one is actually **used**, and fixed the gaps where it wasn't.

## 1. Architecture (as audited)

| Area | Actual implementation |
|---|---|
| Backend | Node 24 + Express 4, `pg` 8 with raw parameterized SQL (no ORM), one `pg.Pool` per process |
| Tenancy | **Schema per tenant.** `withTenant()` sets `search_path` per transaction; `template` schema; `public.companies` |
| Auth | JWT (`authenticate`), `checkSubscription`, `requireRole` / `requireMinRole`, warehouse scope from the JWT (`scopeLocationId`) |
| Database | PostgreSQL 16 on a **shared** server (production `max_connections` 100, about 18 databases) |
| Tenant app | Flutter + Riverpod 2 + Dio |
| Superadmin app | Flutter + Riverpod 2 + Dio. Dashboard and companies only |
| Cache | Redis (ioredis), optional and env-driven. Local only so far; not yet in production |
| Background jobs | PostgreSQL-backed export queue plus a separate worker process |
| Monitoring before this task | pino logs, `/admin/cache/stats`, `/admin/exports/stats`, worker job logs, and the 041 slow-query log |

## 2. The 12 components: status

| # | Component | Shared implementation | Status | Verified usage / gaps closed in this task |
|---|---|---|---|---|
| 1 | Flutter lazy loading | `PagedNotifier` (`core/pagination/paged_list.dart`), **new `QueryPager` + `QueryKey`** (`query_pager.dart`), `PagedFooter`, `LazyGridRows`, `SearchPickerField` | COMPLETED | Inventory, transactions, notifications, predictions, current stock, audit, requests, transfers, racks, bins and pickers page 50 at a time. **Fixed:** stock activity, damaged products, product requests and transfer reports were capped at 200 rows with no paging. They now use `QueryPager` (50 + Load more). |
| 2 | Reusable API pagination | `keysetPage` / `listOrKeyset` / `sendKeyset` (`utils/keyset.js`), `parseLimit` (default 50, max 200, 400 on invalid) | COMPLETED | Every list route uses it (audit: 56 GET routes). Response shape `{success, data, pagination{limit,next_cursor,has_more}}` plus the legacy `meta`. |
| 3 | Cursor (keyset) pagination | HMAC-signed composite cursors, unique `id` tie-breaker, leading-key bound | COMPLETED | All large lists. Legacy `?page=N` is kept for old builds (switch off with `PAGINATION_ALLOW_OFFSET=false`). |
| 4 | Index optimization | migrations 037 / 038 / 040 (applied); no new indexes needed (QUERY_PERFORMANCE §4) | COMPLETED | Identical in every tenant schema; new tenants are cloned from `template`. |
| 5 | Debounced server search | 300–400 ms debounce, server `search`/`q`, stale-response guards | COMPLETED | **Fixed:** the transfers list and transfer report only searched on Enter; both now debounce at 400 ms (Enter still searches immediately). **Fixed (backend):** inconsistent `LIKE` escaping. Every search now uses `likePattern()`, so `%`, `_` and `\` match literally and a repeated `?q=` no longer returns 400. |
| 6 | Server-side filtering | per-route filter builders (`buildTransactionFilters`, `buildCurrentStockFilters`, …), all parameterized | COMPLETED | No user value is concatenated into SQL (audit). Filters apply before paging; scope and RBAC are applied first. |
| 7 | Server-side sorting | sort allowlists (`PRODUCT_SORTS`; fixed keyset orders elsewhere) | COMPLETED | **Fixed:** missing unique tie-breakers on dashboard recent-10, super-admin recent companies, product racks, and the inventory-movement ledger. The last one affects correctness: adjustments replay in a deterministic order. |
| 8 | Redis caching | `utils/cache.js` + `middleware/cache.js` (cache-aside, tenant/scope keys, versioned invalidation, TTL on everything, breaker) | COMPLETED (local) | **Security fix:** the cached transfer summary was keyed by warehouse only, but its query includes transfers awaiting the *viewer's own* approval, so a manager could see a colleague's figures. The key now includes the viewer. **Fixed:** a re-provisioned tenant bumps all its cache versions, and invalidation waits for the first Redis connection after start. Cache-invalidation matrix verified: no write path leaves a cached group stale. Production Redis is not deployed (steps in REDIS.md §6). |
| 9 | Connection management | one pool per process, env-driven (`PG_POOL_MAX`, `PG_IDLE_TIMEOUT_MS`, `PG_CONNECT_TIMEOUT_MS`), named connections, 041 timeouts | COMPLETED / REQUIRES ATTENTION | Connection budget for the shared server is in QUERY_PERFORMANCE §9. PgBouncer is not needed today. **New:** pool usage and connection-wait time appear in `/admin/metrics`. |
| 10 | Background reports | `/exports` queue + worker (REPORTS.txt) | COMPLETED | All 7 Export buttons use it. **Fixed:** two report PDFs (product requests, transfers) silently stopped at 200 rows; one current-stock PDF fetch had no row cap. All client-side PDFs now use one shared **`fetchAllPages()`** (cursor walk with page fallback, capped at 5,000). |
| 11 | Partitioning | yearly RANGE on `stock_transactions` (040, applied) | COMPLETED | Only justified table (PARTITIONING.md). |
| 12 | Monitoring | **new `utils/metrics.js` + `GET /admin/metrics`** | COMPLETED | See §3. |

## 3. Monitoring (component 12)

`GET /api/v1/admin/metrics` (super admin) returns one snapshot per API process since start:

| Signal | Detail |
|---|---|
| API response time | per **route pattern** (never raw URLs): count, p50/p95/p99/max, 4xx/5xx counts, average DB time and query count per request |
| Pagination / dashboard | p50–p99 of paginated list requests; the dashboard route's own figures |
| PostgreSQL | query count, latency percentiles, errors, slow-query count and the **last 20 slow queries** (SQL text only, tenant schema names masked, with route and request ID) |
| Pool | max, total, idle, waiting, max waiting seen, connection-wait p50–p99 |
| Process | RSS, heap, event-loop delay p50/p99/max |
| Redis | hits, misses, hit ratio, bypasses, errors, breaker, memory (existing `cache.stats()`) |
| Background jobs | export counts by status, average processing and queue-wait time, failures, records and bytes (existing stats) |

Also included:
- Slow requests (≥ `METRICS_SLOW_REQUEST_MS`, default 1 s) and slow queries (≥ `METRICS_SLOW_QUERY_MS`, default 500 ms) are logged at WARN.
- A summary line is logged every 5 minutes.
- **`X-Request-Id`** is on every response, so a user report can be matched to its log lines.
- `Server-Timing` (DB / app time) is sent outside production, for browser devtools.
- **Privacy:** no query-string values, bodies, tokens, passwords or user IDs are logged. A test checks this.
- **Overhead**, measured with alternating on/off runs: within noise (≤ 2 ms per request). Kill switch: `METRICS_ENABLED=false`.

## 4. Module-wise audit and checklist

✔ = standard met · ✚ = gap fixed in this task · ○ = not applicable · △ = recommendation (§7)

### Backend modules

| Module | Std. pagination + cursor | Limit capped | Sort allowlist / tie-break | Server search + filters, parameterized | Tenant + RBAC + scope first | Count only when needed | Indexed | Cache where appropriate |
|---|---|---|---|---|---|---|---|---|
| Products | ✔ | ✔ | ✔ (allowlist) ✚ racks tie-break | ✔ trigram | ✔ | first page | ✔ 037/038 | ○ live stock |
| Categories / locations / clusters / relationships | ✔ (full list for dropdowns + cursor) | ✔ | ✔ | ✔ | ✔ | first page | ✔ | ✔ cached + invalidated |
| Racks / bins | ✔ | ✔ | ✔ | ✚ escaping | ✔ | first page (stock-total join removed by the planner) | ✔ | ○ |
| Stock / low stock | ✔ (legacy full list kept △) | ✔ | ✔ | ✔ | ✔ | first page | ✔ | ○ live data (no stale stock validation) |
| Transactions | ✔ | ✔ | ✔ | ✔ | ✔ | first page | ✔ partitioned | summary cached ✔ |
| Transfers | ✔ | ✔ | ✔ ✚ CSV tie-break n/a | ✚ escaping | ✔ | first page | ✔ | ✚ summary key includes viewer |
| Product requests | ✔ | ✔ | ✔ | ✔ | ✔ | first page | ✔ | summary cached ✔ |
| Reports (dashboard, movement, by-*, expiry, current stock, product, inventory movement) | ✔ / aggregates | ✔ | ✚ ledger + recent-10 tie-breaks | ✔ | ✔ | merged into summary pass | ✔ | ✔ display-only aggregates |
| Predictions | ✔ | ✔ | ✔ | ✚ escaping | ✔ | count already cheap (verified plan) | ✔ | summary cached ✔ |
| Audit / notifications / team / exports | ✔ | ✔ | ✔ | ✔ | ✔ | first page | ✔ | ○ |
| Super admin (companies, admins, stats) | ✔ (legacy full list △) | ✔ | ✚ recent-companies tie-break | ✔ | super_admin only | first page | ✔ | dashboard cached ✔ |

### Tenant Flutter modules

| Module / screen | Lazy list | 50 + next page, duplicate guard | Debounced server search | Server filters | Stale-response guard | Background export |
|---|---|---|---|---|---|---|
| Inventory (products) | ✔ SliverList + LazyGridRows | ✔ | ✔ 350 ms | ✔ | ✔ | ○ |
| Transactions | ✔ | ✔ | ○ (type chips) | ✔ | ✔ | via reports ✔ |
| Notifications | ✔ | ✔ | ○ | ✔ | ✔ | ○ |
| Audit | ✔ | ✔ ✚ duplicate rows skipped | ○ | ✔ | ✔ | ○ |
| Requests list | ✔ | ✔ ✚ duplicate rows skipped | ○ △ | ✔ | ✔ | ○ |
| Transfers list | ✔ | ✔ ✚ duplicate rows skipped | ✚ 400 ms | ✔ | ✔ | ○ |
| Predictions | table △ | ✔ (Load more) | ✔ 400 ms | ✔ | ✔ | ✔ ✚ PDF fetch fixed |
| Report: current stock | table △ | ✔ | product picker ✔ | ✔ | ✔ | ✔ ✚ PDF capped |
| Report: stock activity | table △ | ✚ 50 + Load more (was 200 cap) | picker ✔ | ✔ | ✔ | ✔ |
| Report: damaged products | table △ | ✚ 50 + Load more (was 200 cap) | picker ✔ | ✔ | ✔ | ✔ |
| Report: product requests | table △ | ✚ 50 + Load more (was 200 cap) | picker ✔ | ✔ | ✔ | ✔ ✚ PDF no longer cut at 200 |
| Report: transfers | table △ | ✚ 50 + Load more (was 200 cap) | ✚ 400 ms | ✔ | ✔ | ✔ ✚ PDF no longer cut at 200; chart now uses whole-set server totals |
| Settings: racks / bins | ✔ | ✔ (Load more) | ✔ 400 ms | ✔ | ✔ | ○ |
| Rack detail (assign sheet) | △ | △ 200 rows | ✔ 350 ms ✚ timer cancelled on close | ○ | ✔ | ○ |
| Analytics | fixed top-N | △ downloads full low-stock / expiry lists | ○ | ✔ | ✔ | ○ |
| Dashboard / settings menus / forms / scan | ○ fixed content | ○ | pickers ✔ | ○ | ○ | ○ |

### Superadmin app

| Screen | Status |
|---|---|
| Dashboard | ✔ one aggregate call, cached server-side |
| Companies | △ full list plus on-device search and status filter. Fine at today's 2 (production) / 26 (TEST) tenants. Server-side search would **change behaviour**: the app searches admin **names**, which live inside each tenant schema. See §7. |

## 5. Changes made in this task

**Backend:**
- `src/utils/metrics.js` (new), `src/index.js`, `src/utils/db.js`, `src/routes/admin.js` (`/admin/metrics`): component 12.
- `src/routes/transfers.js`: cache key includes the viewer (**security**); `by_warehouse` whole-set totals (additive field); `likePattern`.
- `src/routes/reports.js`: `period` clamped to 1–3,650 days; deterministic ledger replay (`id` tie-break); recent-10 tie-break.
- `src/routes/racks.js`, `bins.js`, `predictions.js`: shared `likePattern()`.
- `src/routes/admin.js`, `products.js`: tie-breakers.
- `src/utils/cache.js`: invalidation waits for the first connection after start (bounded; never during an outage).
- `src/utils/tenantProvisioning.js`: a new tenant bumps all its cache versions.
- `.env.example`: `METRICS_*`.
- Tests: `test/metrics.test.js` (new, 5); `test/pagination.integration.test.js` isolated from a local Redis.

**Tenant app:**
- `core/pagination/query_pager.dart` (new: `QueryKey`, `QueryPager`) and `core/pagination/fetch_all.dart` (new: `fetchAllPages`).
- Four report providers and screens moved to paging; the PDF actions fixed; the transfer chart uses server totals.
- `fetchAllTransactions`, `fetchAllCurrentStock` and `fetchAllPredictions` now delegate to the shared helper.
- Transfers list and transfer report: debounced search.
- Audit, requests and transfers: duplicate rows skipped when appending pages.
- Rack detail: debounce cancelled when the sheet closes.
- Tests: `test/standard_pagination_test.dart` (new, 6).

## 6. Test results

| Suite | Result |
|---|---|
| Backend unit (`npm test`, includes 5 new monitoring tests) | **41 pass, 0 fail** (4 DB suites skipped without their URLs) |
| Pagination integration: every list, sort, filter and cursor walk vs SQL; tenant isolation; RBAC; concurrent updates | **28 / 28** |
| Export integration | **13 / 13** |
| Response equality, 63 endpoint variants (previous task); transfer `by_warehouse` vs independent SQL | identical |
| Flutter tenant `flutter test` (includes 6 new pagination tests) | **82 / 82** |
| `flutter analyze`: tenant app and superadmin app | no issues |
| Monitoring overhead (alternating runs, monitoring on vs off) | ≤ 2 ms per request (within noise) |

Performance comparisons for the query work are in `QUERY_PERFORMANCE.md` §3 (local 10 lakh rows and read-only production).

## 7. Remaining issues and recommendations

| Status | Item |
|---|---|
| REQUIRES APPROVAL | **Deploy** the API, the worker and the tenant app. Everything above is code-only. |
| REQUIRES ATTENTION | **Legacy unbounded responses.** `GET /stock`, `/stock/low`, `/reports/current-stock`, `/reports/expiry-alerts`, `/reports/inventory-movement`, `/team` and `/admin/companies` return the full list when a client sends no `limit`. They are kept for older app builds. Once every installed app pages, add a hard cap (or make paging the default) and set `PAGINATION_ALLOW_OFFSET=false`. |
| REQUIRES ATTENTION | **Legacy synchronous CSV endpoints** (`/reports/export/csv`, `/current-stock/export/csv`, `/predictions/export/csv`, `/product-requests/export/csv`, `/transfers/export/csv`) build files in memory. The app no longer uses them (it uses `/exports`). Remove them, or cap them, after the rollout. |
| PROPOSAL | **Analytics:** it downloads every low-stock and expiry row to show the top 10 and 8, ranked by an urgency ratio the API doesn't offer. Add a server-side `sort=urgency` with a `limit`, then page. |
| PROPOSAL | **Superadmin companies:** store the primary admin's name and email in `public` (for example on `companies`) to allow a server-side, paged and debounced search that keeps today's matching. Needed only when tenants number in the hundreds. |
| PROPOSAL | **Report tables:** these are column tables that grow by 50 rows per "Load more". Rendering them in a lazy sliver would bound widget count for users who load thousands of rows. It is a layout refactor, so it's left for a UI-approved change. |
| INFO | Rack detail stock (`limit=200`) and the movement-summary report (one row per product with `group_by=product`) are not paged yet; both need a paging design for their summary figures. |
| INFO | Dialog and sheet text controllers in settings editors aren't explicitly disposed. They are released when the sheet closes; disposing during the close animation can itself throw. |
