-- ============================================================================
-- 037 — Indexes for server-side pagination (template + every existing tenant)
-- ============================================================================
-- Supports the paginated list endpoints (see src/utils/feedPage.js,
-- src/utils/listPage.js, response.js PAGE_SIZES):
--
--   * stock_transactions (created_at desc, id desc)
--   * audit_log          (created_at desc, id desc)
--       keyset (?cursor=) pagination seeks `(created_at, id) < (…)` and the
--       offset path orders by the same pair — one index range scan per page.
--   * products (created_at desc, id desc)  — Inventory list order.
--   * products (lower(name)…) is NOT needed: lists order by plain `name`, so
--     products (name, id) serves the pickers / predictions / movement report.
--   * GIN trigram indexes on products name / sku / barcode so the
--     `ILIKE '%term%'` searches stay index-assisted at 1 lakh+ products.
--     Only created when the pg_trgm extension is (or can be) installed;
--     otherwise skipped with a NOTICE — search still works, just unindexed.
--
-- Already present before 037 (027/028/033) and therefore NOT duplicated:
-- stock_transactions (product_id|from_location_id|to_location_id|
-- transaction_type, created_at desc), transfers/product_requests/audit_log
-- (created_at desc), notifications (user_id, created_at desc),
-- stock unique (product_id, location_id), stock (location_id),
-- products (category_id), racks (location_id), bins (rack_id).
--
-- Additive and idempotent: `create index if not exists`, nothing is dropped,
-- no data is touched. New tenants inherit these from `template`
-- (tenantProvisioning.js clones with LIKE … INCLUDING ALL).
--
-- Runs in one transaction, so plain CREATE INDEX briefly blocks WRITES (not
-- reads) on each table while it builds. On a very large production table you
-- may prefer to run the equivalent `create index concurrently if not exists`
-- statements per schema by hand, outside a transaction, before this file
-- (this file then finds them present and does nothing).
-- ============================================================================

do $outer$
begin
  begin
    create extension if not exists pg_trgm;
  exception when others then
    raise notice '037: pg_trgm not available (%), trigram search indexes will be skipped', sqlerrm;
  end;
end
$outer$;

do $$
declare
  s record;
  v_trgm_schema text;
begin
  select n.nspname into v_trgm_schema
  from pg_opclass o join pg_namespace n on n.oid = o.opcnamespace
  where o.opcname = 'gin_trgm_ops'
  limit 1;

  for s in
    select 'template'::text as schema_name
    where exists (select 1 from pg_namespace where nspname = 'template')
    union
    select c.schema_name from public.companies c
    join pg_namespace n on n.nspname = c.schema_name
    order by 1
  loop
    if to_regclass(format('%I.stock_transactions', s.schema_name)) is not null then
      execute format('create index if not exists stock_transactions_created_id_idx on %I.stock_transactions (created_at desc, id desc)', s.schema_name);
    end if;
    if to_regclass(format('%I.audit_log', s.schema_name)) is not null then
      execute format('create index if not exists audit_log_created_id_idx on %I.audit_log (created_at desc, id desc)', s.schema_name);
    end if;
    if to_regclass(format('%I.products', s.schema_name)) is not null then
      execute format('create index if not exists products_created_id_idx on %I.products (created_at desc, id desc)', s.schema_name);
      execute format('create index if not exists products_name_id_idx on %I.products (name, id)', s.schema_name);
      if v_trgm_schema is not null then
        execute format('create index if not exists products_name_trgm_idx on %I.products using gin (name %I.gin_trgm_ops)', s.schema_name, v_trgm_schema);
        execute format('create index if not exists products_sku_trgm_idx on %I.products using gin (sku %I.gin_trgm_ops)', s.schema_name, v_trgm_schema);
        if exists (select 1 from information_schema.columns
                   where table_schema = s.schema_name and table_name = 'products' and column_name = 'barcode') then
          execute format('create index if not exists products_barcode_trgm_idx on %I.products using gin (barcode %I.gin_trgm_ops) where barcode is not null', s.schema_name, v_trgm_schema);
        end if;
      end if;
    end if;
    raise notice '037: indexes ensured on %', s.schema_name;
  end loop;
end
$$;

-- Verify:
--   select schemaname, indexname from pg_indexes
--   where indexname in ('stock_transactions_created_id_idx','audit_log_created_id_idx',
--                       'products_created_id_idx','products_name_id_idx','products_name_trgm_idx')
--   order by 1, 2;
