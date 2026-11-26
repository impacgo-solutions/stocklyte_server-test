-- ============================================================================
-- 038 — Index optimization from the 2026-11-25 index audit
--        (template + every existing tenant; built CONCURRENTLY)
-- ============================================================================
-- Only indexes that measurably fixed a real query are created. Measured with
-- test/indexBenchmark.js on 1 lakh products / 10 lakh transactions:
--
--   products_lower_sku_idx  products (lower(sku))
--     Barcode scan fallback (GET /products/barcode/:code — manual SKU entry):
--     `where lower(sku) = lower($1)` was a full scan of products.
--     16.5 ms -> 0.02 ms, rows read 100,000 -> 1.               ~3 MB / 1 lakh products
--
--   stock_transactions_expiry_idx
--     stock_transactions (expiry_date, product_id)
--     where transaction_type = 'in' and expiry_date is not null
--     Expiry alerts (GET /reports/expiry-alerts) "which products have an
--     expiring lot" was a full scan of every transaction.
--     247 ms -> 0.8 ms, rows read 999,999 -> 5,000.             ~0.5 MB (partial)
--
--   notifications_user_unread_idx
--     notifications (user_id) where is_read = false
--     Unread badge count (GET /notifications, first page) scanned the user's
--     whole inbox.  13.8 ms -> 1.2 ms, rows read 200,000 -> 4,000.  ~50 kB (partial)
--
-- Rejected after measuring (no plan change, only write/storage cost):
--   transfers (status, created_at, id), product_requests (status, created_at,
--   id), audit_log (table_name, created_at, id) — the existing created_at
--   indexes already serve those lists in < 0.2 ms.
--
-- HOW TO RUN — psql only (uses \gexec), NOT inside a transaction:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/038_index_optimization.sql
-- `CREATE INDEX CONCURRENTLY` does not block inserts/updates while it builds.
-- Idempotent: re-running skips indexes that already exist and are valid.
-- If a concurrent build fails it leaves an INVALID index behind; step 1 drops
-- such leftovers on the next run so they are rebuilt cleanly. Step 3 prints
-- the result (expected: missing=0, invalid=0).
-- Rollback: migrations/038_index_optimization_rollback.sql
-- New tenants inherit these from `template` (tenantProvisioning.js clones
-- with LIKE … INCLUDING ALL and aligns index names with the template).
-- ============================================================================

\set ON_ERROR_STOP on

-- 1. Drop INVALID leftovers of these indexes from an earlier failed build.
select format('drop index concurrently if exists %I.%I', n.nspname, c.relname)
from pg_index i
join pg_class c on c.oid = i.indexrelid
join pg_namespace n on n.oid = c.relnamespace
where not i.indisvalid
  and c.relname in ('products_lower_sku_idx', 'stock_transactions_expiry_idx', 'notifications_user_unread_idx')
\gexec

-- 2. Build (one statement per schema, each committed on its own).
with s as (
  select 'template'::text as n where exists (select 1 from pg_namespace where nspname = 'template')
  union
  select c.schema_name from public.companies c join pg_namespace ns on ns.nspname = c.schema_name
)
select stmt from (
  select n, 1 as o, format('create index concurrently if not exists products_lower_sku_idx on %I.products (lower(sku))', n) as stmt
  from s where to_regclass(format('%I.products', n)) is not null
  union all
  select n, 2, format('create index concurrently if not exists stock_transactions_expiry_idx on %I.stock_transactions (expiry_date, product_id) where transaction_type = ''in'' and expiry_date is not null', n)
  from s where to_regclass(format('%I.stock_transactions', n)) is not null
  union all
  select n, 3, format('create index concurrently if not exists notifications_user_unread_idx on %I.notifications (user_id) where is_read = false', n)
  from s where to_regclass(format('%I.notifications', n)) is not null
) x
order by n, o
\gexec

-- 3. Verify: every schema has all three, none invalid.
with s as (
  select 'template'::text as n union
  select c.schema_name from public.companies c join pg_namespace ns on ns.nspname = c.schema_name
), want(idx) as (
  values ('products_lower_sku_idx'), ('stock_transactions_expiry_idx'), ('notifications_user_unread_idx')
)
select count(*) as expected,
       count(*) filter (where to_regclass(format('%I.%I', s.n, w.idx)) is null) as missing,
       count(*) filter (where i.indisvalid is false) as invalid
from s cross join want w
left join pg_index i on i.indexrelid = to_regclass(format('%I.%I', s.n, w.idx));
