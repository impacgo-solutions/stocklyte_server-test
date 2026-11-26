-- Rollback for 038_index_optimization.sql — drops ONLY the three indexes 038
-- created, in every tenant and in `template`. Data is never touched; queries
-- keep working (they just fall back to the slower plans measured in 038).
-- psql only (uses \gexec); DROP INDEX CONCURRENTLY does not block writes.
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/038_index_optimization_rollback.sql

\set ON_ERROR_STOP on

select format('drop index concurrently if exists %I.%I', n.nspname, c.relname)
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where c.relkind = 'i'
  and c.relname in ('products_lower_sku_idx', 'stock_transactions_expiry_idx', 'notifications_user_unread_idx')
  and (n.nspname = 'template' or n.nspname in (select schema_name from public.companies))
\gexec

select count(*) as remaining
from pg_class
where relkind = 'i'
  and relname in ('products_lower_sku_idx', 'stock_transactions_expiry_idx', 'notifications_user_unread_idx');
