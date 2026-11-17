-- ============================================================================
-- 032 — Rack/bin allocation drift fix (EXISTING tenant schemas)
-- ============================================================================
-- Run AFTER 031_rack_allocation_sync_template.sql. Idempotent.
-- A. Re-clones EVERY template function into every tenant (same mechanism as
--    028), so the H6 single-variant md5 property is preserved and the new
--    release_* / guard_allocation_limit functions and the reordered
--    restore_damaged_stock land everywhere.
-- B. Installs the allocation triggers per tenant.
-- Does not modify any stock / rack_stock / bin_stock rows.
-- ============================================================================

-- ── A. Clone canonical functions into every tenant ─────────────────────────
do $clone$
declare
  r   record;
  fn  record;
  v_def text;
begin
  for r in select schema_name as s from public.companies order by schema_name loop
    if r.s !~ '^[a-z][a-z0-9_]{2,63}$' then
      raise warning 'Skipping unexpected schema name %', r.s;
      continue;
    end if;

    -- Drop tenant overloads that template no longer has (e.g. an old
    -- 5-arg stock_out next to the 6-arg one) — they make calls ambiguous
    -- and are exactly the "divergent versions" H6 is about.
    for fn in
      select p.oid, p.proname, pg_get_function_identity_arguments(p.oid) as args
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = r.s
        and p.proname in (select tp.proname from pg_proc tp join pg_namespace tn on tn.oid = tp.pronamespace where tn.nspname = 'template')
        and not exists (
          select 1 from pg_proc tp join pg_namespace tn on tn.oid = tp.pronamespace
          where tn.nspname = 'template' and tp.proname = p.proname
            and pg_get_function_identity_arguments(tp.oid) = pg_get_function_identity_arguments(p.oid)
        )
    loop
      raise notice '[%] dropping stale overload %(%)', r.s, fn.proname, fn.args;
      execute format('drop function %I.%I(%s)', r.s, fn.proname, fn.args);
    end loop;

    for fn in
      select p.oid, p.proname
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'template' and p.prokind = 'f'
      order by p.proname
    loop
      v_def := regexp_replace(pg_get_functiondef(fn.oid), '\mtemplate\M', r.s, 'g');
      execute v_def;
    end loop;
    raise notice '[%] functions refreshed from template', r.s;
  end loop;
end;
$clone$;

-- ── B. Allocation triggers (every tenant)
do $alloc_triggers$
declare r record;
begin
  for r in select schema_name::text as s from public.companies order by schema_name loop
    execute format($t$drop trigger if exists stock_release_rack_allocations on %1$I.stock$t$, r.s);
    execute format($t$create trigger stock_release_rack_allocations after update of quantity on %1$I.stock
                     for each row when (new.quantity < old.quantity) execute function %1$I.release_rack_allocations()$t$, r.s);
    execute format($t$drop trigger if exists rack_stock_release_bin_allocations on %1$I.rack_stock$t$, r.s);
    execute format($t$create trigger rack_stock_release_bin_allocations after update of quantity on %1$I.rack_stock
                     for each row when (new.quantity < old.quantity) execute function %1$I.release_bin_allocations()$t$, r.s);
    execute format($t$drop trigger if exists rack_stock_guard_allocation on %1$I.rack_stock$t$, r.s);
    execute format($t$create trigger rack_stock_guard_allocation before insert or update of quantity on %1$I.rack_stock
                     for each row execute function %1$I.guard_allocation_limit()$t$, r.s);
    execute format($t$drop trigger if exists bin_stock_guard_allocation on %1$I.bin_stock$t$, r.s);
    execute format($t$create trigger bin_stock_guard_allocation before insert or update of quantity on %1$I.bin_stock
                     for each row execute function %1$I.guard_allocation_limit()$t$, r.s);
    raise notice '[%] allocation triggers installed', r.s;
  end loop;
end;
$alloc_triggers$;
