-- 033 — Tenant parity fixes found by the 2026-11-17 new-tenant acceptance test.
-- Idempotent; never deletes data. Run after 001–032.
--
-- 1. template.product_requests.status defaulted to 'pending', which is NOT in that
--    table's own status CHECK list ('requested','assigned',...). Every code path passes
--    status explicitly (create_product_request inserts 'assigned'), so this was latent,
--    but any insert relying on the default would fail with a CHECK violation, and every
--    newly provisioned tenant inherited the bad default (tenants created from 001/002
--    already have 'requested'). Align template + all tenants on 'requested'.
--
-- 2. Re-create any trigger that exists on a `template` table but is missing on the same
--    table in a tenant schema (found: nagasai_test was missing audit_products,
--    audit_stock, audit_locations, products_updated_at, stock_updated_at and
--    stock_low_stock_check — i.e. no audit trail, no updated_at maintenance and no
--    low-stock notifications for that tenant). The definition is taken verbatim from
--    template with the schema qualifier rewritten, matching how
--    src/utils/tenantProvisioning.js and 028 clone functions.

do $$
declare
  r record;
  t record;
  v_def text;
begin
  -- 1. status default
  if exists (select 1 from information_schema.columns
             where table_schema = 'template' and table_name = 'product_requests' and column_name = 'status'
               and column_default is distinct from '''requested''::text') then
    alter table template.product_requests alter column status set default 'requested';
    raise notice 'template.product_requests.status default -> requested';
  end if;

  for r in select c.schema_name from public.companies c
           join pg_namespace n on n.nspname = c.schema_name loop
    if exists (select 1 from information_schema.columns
               where table_schema = r.schema_name and table_name = 'product_requests' and column_name = 'status'
                 and column_default = '''pending''::text') then
      execute format('alter table %I.product_requests alter column status set default %L', r.schema_name, 'requested');
      raise notice '%.product_requests.status default -> requested', r.schema_name;
    end if;
  end loop;

  -- 2. missing triggers
  for r in select c.schema_name from public.companies c
           join pg_namespace n on n.nspname = c.schema_name loop
    for t in
      select cl.relname as table_name, tg.tgname, pg_get_triggerdef(tg.oid) as def,
             p.proname as func_name
      from pg_trigger tg
      join pg_class cl on cl.oid = tg.tgrelid
      join pg_namespace ns on ns.oid = cl.relnamespace
      join pg_proc p on p.oid = tg.tgfoid
      where ns.nspname = 'template' and not tg.tgisinternal
    loop
      continue when not exists (select 1 from pg_tables where schemaname = r.schema_name and tablename = t.table_name);
      continue when exists (
        select 1 from pg_trigger tg2
        join pg_class c2 on c2.oid = tg2.tgrelid
        join pg_namespace n2 on n2.oid = c2.relnamespace
        where n2.nspname = r.schema_name and c2.relname = t.table_name and tg2.tgname = t.tgname);
      if not exists (select 1 from pg_proc p2 join pg_namespace n3 on n3.oid = p2.pronamespace
                     where n3.nspname = r.schema_name and p2.proname = t.func_name) then
        raise warning '%: trigger % on % skipped — function % missing', r.schema_name, t.tgname, t.table_name, t.func_name;
        continue;
      end if;
      v_def := regexp_replace(t.def, '\mtemplate\.', quote_ident(r.schema_name) || '.', 'g');
      execute v_def;
      raise notice '%: created missing trigger % on %', r.schema_name, t.tgname, t.table_name;
    end loop;
  end loop;
end $$;

-- Verify:
--   select table_schema, column_default from information_schema.columns
--   where table_name = 'product_requests' and column_name = 'status' and column_default <> '''requested''::text';
--   -- expect 0 rows
