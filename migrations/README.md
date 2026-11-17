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
