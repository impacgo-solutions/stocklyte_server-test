# Cluster-Based Product Request & Rejection Workflow — DB migrations

Run these **manually**, in order, against your database (Supabase SQL editor,
or `psql "$DATABASE_URL"`). Both files are idempotent — safe to re-run if
something fails partway and you re-run after fixing it.

1. `001_cluster_request_workflow_template.sql`
   Updates the `template` schema only. After this, every **newly
   provisioned** tenant (new company created from the Super Admin app, or a
   self-service signup) automatically gets the full feature — no further
   action needed for future tenants.

2. `002_cluster_request_workflow_existing_tenants.sql`
   Run this **after** #1. Loops over every row in `public.companies` and
   brings each existing tenant schema (including `impacgo_demo`, repairing
   its old prototype tables in place) up to the same shape.

Neither script drops or renames any existing table/column, and neither
touches `public.companies`, `public.super_admins`, or `public.tenant_user_index`
— the Super Admin app and its data are untouched.

## Verify after running both

```sql
-- 1. Every tenant now has the new tables
select schema_name from public.companies c
where not exists (
  select 1 from information_schema.tables t
  where t.table_schema = c.schema_name and t.table_name = 'product_requests'
);
-- expect: 0 rows

-- 2. impacgo_demo's prototype rows survived and now point at admin_users
select conname, confrelid::regclass
from pg_constraint
where conrelid = 'impacgo_demo.product_requests'::regclass and contype = 'f';
-- expect product_requests_requested_by_fkey -> impacgo_demo.admin_users (not profiles)

-- 3. New stock columns exist and default to 0
select product_id, quantity, reserved_quantity, in_transit_quantity, damaged_quantity
from impacgo_demo.stock limit 5;

-- 4. template schema has the new functions
select proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'template' and proname like '%product_request%';
-- expect: create_product_request, reject_product_request, accept_product_request,
--         receive_product_request, cancel_product_request
```

## What you still need to do manually

- Run both `.sql` files (in order) against your real database.
- Nothing else on the DB side — the backend and app code changes (already
  implemented) only assume the shapes these two scripts create.

## 027–030 — Data-integrity hardening (applied to the TEST DB 2026-11-17)

Run in order, after everything up to 026:

1. `027_data_integrity_template.sql` — `template` schema: canonical versions of
   every stock / request / transfer SQL function (quantity guards, available =
   quantity − reserved, FOR UPDATE row locks, rack-capacity lock, routing
   advisory lock, 004 cancel-after-accept fix, low-stock de-dupe), CHECK
   constraints (incl. `reserved_quantity <= quantity`), history FKs switched
   from CASCADE to RESTRICT, `guard_stock_row_delete` trigger on
   stock / rack_stock / bin_stock, missing indexes, case-insensitive unique
   category names / user emails.
2. `028_data_integrity_existing_tenants.sql` — copies every `template`
   function into each tenant verbatim (drops stale overloads) and applies the
   same constraint / FK / trigger / index block per tenant.
3. `029_tenant_user_index_email.sql` — public only: backfills
   `tenant_user_index.email`, unique on `lower(email)` (kept GLOBAL — login
   resolves the tenant from the email alone).
4. `030_cron_job_runs.sql` — public only: per-day claim table for the trial
   expiry cron (multi-instance de-dupe, together with an advisory lock).

All four are idempotent and never delete data: anomalies are reported as
WARNINGs and the affected constraint is added NOT VALID / index skipped.
`004_fix_cancel_after_accept.sql` is superseded by 027/028 (same fix included).

## 031–032 — Rack/bin allocation drift (applied to the TEST DB 2026-11-17)

1. `031_rack_allocation_sync_template.sql` — triggers on `template`: a drop in
   `stock.quantity` releases rack allocations (largest allocation first, then
   rack code) so sum(rack_stock) <= on-hand; a drop in `rack_stock` releases
   bin allocations the same way; `guard_allocation_limit` rejects any
   allocation INCREASE beyond what backs it (23514). Re-issues
   `restore_damaged_stock` so on-hand is credited before the rack grows.
2. `032_rack_allocation_sync_existing_tenants.sql` — re-clones all template
   functions into every tenant (H6 md5 stays single-variant) and installs the
   triggers.

`manual_repair_rack_drift.sql` is NOT a migration: a one-off, reviewed repair
for rows that drifted before 031 (dry-run SELECTs first; repair section ends in
ROLLBACK until you switch it to COMMIT).

## 035–036 — Per-warehouse low-stock alerts (applied to the TEST DB 2026-11-17)

1. `035_low_stock_alerts_template.sql` — `template`: `stock_alerts` table (one
   OPEN alert per product+location via a partial unique index), 
   `notifications.related_location_id`, `notifications_type_check` gains
   `out_of_stock`, rewritten `notify_low_stock()` (AVAILABLE = quantity −
   reserved; low/out levels; recipients = admins + that warehouse's active
   managers/staff; notify on open and on low→out only; auto-resolve above
   threshold) and the trigger now fires on `reserved_quantity` changes too.
2. `036_low_stock_alerts_existing_tenants.sql` — same objects per tenant,
   re-clones every template function (single md5 variant), re-creates the
   trigger, and silently backfills OPEN alert state for pairs already low
   (no notifications sent).

New tenants get all of it from `src/utils/tenantProvisioning.js`. The same
rule is used by the API read paths via `src/utils/stockLevel.js`.

## 037 — Pagination indexes (applied to TEST and PRODUCTION (stocklyte_production) 2026-11-25)

`037_pagination_indexes.sql` — one file for `template` AND every existing
tenant (indexes only, idempotent, nothing dropped, no data touched):
`(created_at desc, id desc)` on `stock_transactions`, `audit_log` and
`products` (keyset cursors + deterministic page order), `products (name, id)`,
and — when the `pg_trgm` extension is available — GIN trigram indexes on
`products.name / sku / barcode` so `ILIKE '%term%'` searches stay indexed at
1 lakh+ products. Plain `CREATE INDEX` briefly blocks writes on each table
while it builds; for very large production tables see the note in the file
about running `create index concurrently` by hand first.

Verified on a throwaway database with 1 lakh+ rows by
`test/pagination.integration.test.js` (`npm run test:pagination`, needs
`PAGINATION_TEST_DATABASE_URL` pointing at a database whose name contains
"test").

## manual_drop_redundant_indexes.sql (applied to TEST and PRODUCTION 2026-11-25)

Dropped 8 indexes that were exact leading prefixes of another index on the
same table (`bins_rack_idx`, `racks_location_idx`,
`transfer_items_transfer_id_idx`, `cluster_relationships_source_idx`,
`location_routing_rules_source_idx`, `product_request_routes_request_idx`,
and — superseded by 037 — `stock_transactions_created_idx`,
`audit_log_created_idx`). TEST: 216 dropped (template + 26 tenants);
PRODUCTION: 24 (template + 2 tenants). Dry run first, 5 s lock timeout, all
covering indexes verified present, 0 invalid indexes, EXPLAIN confirms the
covering indexes now serve those lookups. New tenants no longer get them
(cloned from `template`).

Note: older migrations (001/002, 006–017, 027/028) still contain
`create index if not exists` for some of these names. Re-running one of those
files would recreate the index — harmless, just redundant again; re-run this
script afterwards if that happens.

## 038 — Index optimization (applied to TEST and PRODUCTION 2026-11-25)

TEST: 81 indexes (template + 26 tenants), PRODUCTION: 9 (template + 2 tenants);
missing = 0, invalid = 0. Production check (impacgo_demo, 221,677 transactions):
expiry query 16.3 ms / 4,437 buffers (parallel seq scan) -> index-only scan,
95 buffers; SKU fallback and unread badge also use the new indexes.

`038_index_optimization.sql` (psql only — uses `\gexec`; builds with
`CREATE INDEX CONCURRENTLY`, so writes are never blocked) adds the only three
indexes that measurably fixed a real query in `test/indexBenchmark.js`
(1 lakh products, 10 lakh transactions):

| index | query | before → after |
|---|---|---|
| `products_lower_sku_idx` (lower(sku)) | barcode scan SKU fallback | 16.5 ms → 0.02 ms |
| `stock_transactions_expiry_idx` (expiry_date, product_id) partial | expiry alerts | 247 ms → 0.8 ms |
| `notifications_user_unread_idx` (user_id) partial | unread badge | 13.8 ms → 1.2 ms |

Run: `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/038_index_optimization.sql`
— the last output row must read `missing = 0, invalid = 0`. Re-running is
safe (skips existing, rebuilds any INVALID leftover of a failed build).
Rollback: `038_index_optimization_rollback.sql`. Verified locally: apply,
re-run, failed-build repair, rollback, re-apply, and new-tenant provisioning.

## 039 — Background report exports (applied to TEST and PRODUCTION 2026-11-25)

`039_export_jobs.sql` adds:
- `public.export_jobs`, which holds job metadata and also serves as the worker queue;
- in every tenant schema and in `template`: `notifications.related_export_id`, and type `export` in the notifications type check.

It is additive and idempotent, and modifies no existing data. Applied atomically (one transaction, 5 s lock timeout): TEST — 27 schemas in 258 ms; production — 3 schemas in 224 ms. Verified: table, RLS, 7 indexes, and the column and constraint in every schema.

Run: `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/039_export_jobs.sql`

Details: `docs/EXPORTS.md`.

## 040 — stock_transactions partitioning (applied to TEST and PRODUCTION 2026-11-25)

The file is `migrations/proposed/040_partition_stock_transactions.sql`. It only creates the kit functions in `public`. Tenants were then converted with `stocklyte_partition_stock_transactions(<tenant>, 'year')`, one transaction per tenant:
- **TEST:** 26/26 tenants.
- **Production:** 2/2 tenants. `impacgo_demo` (221,677 rows) took 3.6 s.

Every conversion was verified: same rows, same quantity totals, and an empty DEFAULT partition.

`template` is still a plain table. Convert it only after the new API (which includes the provisioning hook) is deployed.

The old tables are kept as `stock_transactions_legacy` for rollback. Dropping them requires approval.

Audit, benchmarks, operations and rollback: `docs/PARTITIONING.md`.

## 041 — per-database settings (applied to TEST and PRODUCTION 2026-11-25)

Files: `migrations/proposed/041_database_settings.sql` and `041_database_settings_rollback.sql`. Run both with `-v db=<database>`.

They set, for that database only:
- `idle_in_transaction_session_timeout` = 60s
- `statement_timeout` = 60s
- `log_min_duration_statement` = 500ms
- `log_lock_waits` = on
- `track_io_timing` = on

They don't affect the other databases on the shared server and need no restart. Apply and rollback were tested on a local throwaway database. **Applied on 2026-11-25** to `stocklyte_test` and `stocklyte_production`, and verified from a new session. The export worker's per-job 5 min override still works.

See `docs/QUERY_PERFORMANCE.md` §9.

## 042 — `tenant_user_index.email` NOT NULL (applied to TEST and PRODUCTION (stocklyte_production) 2026-11-26)

`migrations/042_tenant_user_index_email_not_null.sql`. A login entry with an empty email is a user who can never sign in and is invisible to the duplicate-email check. That is how `krish@gmail.com` and `saikumar@gmail.com` each ended up as users in two companies on TEST; both were resolved first. The migration refuses to run while any empty-email rows remain. Production had none (43 users checked). Rollback: `alter table public.tenant_user_index alter column email drop not null;`
