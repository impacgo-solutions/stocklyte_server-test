-- ============================================================================
-- 036 — Per-warehouse low-stock alerts (EXISTING tenant schemas)
-- ============================================================================
-- Run AFTER 035_low_stock_alerts_template.sql. Idempotent.
-- A. Per tenant: notifications.type CHECK gains 'out_of_stock';
--    notifications.related_location_id (+FK), the stock_alerts
--    table with the template's exact constraint/index names, RLS.
-- B. Re-clones EVERY template function into every tenant (same mechanism as
--    028/032) so each function stays a single md5 variant across template +
--    all tenants.
-- C. Re-creates stock_low_stock_check to also fire on reserved_quantity.
-- D. Backfill: OPEN alert state for every (product, location) that is already
--    low/out right now — silently, NO notifications (users already got the
--    old-style alert; a migration must not cause a notification burst).
-- Does not modify any stock rows.
-- ============================================================================

-- ── A. Schema objects ──────────────────────────────────────────────────────
do $objs$
declare r record;
begin
  for r in select schema_name::text as s from public.companies order by schema_name loop
    if r.s !~ '^[a-z][a-z0-9_]{2,63}$' then
      raise warning 'Skipping unexpected schema name %', r.s;
      continue;
    end if;

    execute format('alter table %I.notifications add column if not exists related_location_id uuid', r.s);
    if not exists (select 1 from pg_constraint
                   where conname = 'notifications_related_location_id_fkey'
                     and conrelid = format('%I.notifications', r.s)::regclass) then
      execute format('alter table %1$I.notifications add constraint notifications_related_location_id_fkey
                        foreign key (related_location_id) references %1$I.locations(id) on delete set null', r.s);
    end if;

    -- notifications.type gains 'out_of_stock' (see 035).
    execute format('alter table %I.notifications drop constraint if exists notifications_type_check', r.s);
    execute format($c$alter table %I.notifications add constraint notifications_type_check
      check (type = any (array['low_stock'::text, 'out_of_stock'::text, 'transfer'::text, 'system'::text, 'product_request'::text]))$c$, r.s);

    execute format($t$
      create table if not exists %1$I.stock_alerts (
        id               uuid primary key default gen_random_uuid(),
        product_id       uuid not null,
        location_id      uuid not null,
        level            text not null,
        available        numeric not null default 0,
        threshold        numeric not null default 10,
        opened_at        timestamptz not null default now(),
        level_changed_at timestamptz not null default now(),
        last_notified_at timestamptz,
        resolved_at      timestamptz,
        constraint stock_alerts_level_check check (level in ('low_stock', 'out_of_stock')),
        constraint stock_alerts_product_id_fkey foreign key (product_id) references %1$I.products(id) on delete cascade,
        constraint stock_alerts_location_id_fkey foreign key (location_id) references %1$I.locations(id) on delete cascade
      )$t$, r.s);
    execute format('create unique index if not exists stock_alerts_open_uniq on %I.stock_alerts (product_id, location_id) where resolved_at is null', r.s);
    execute format('create index if not exists stock_alerts_location_open_idx on %I.stock_alerts (location_id) where resolved_at is null', r.s);
    execute format('alter table %I.stock_alerts enable row level security', r.s);
    raise notice '[%] stock_alerts ready', r.s;
  end loop;
end;
$objs$;

-- ── B. Clone canonical functions into every tenant ─────────────────────────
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

-- ── C. Trigger (every tenant) ──────────────────────────────────────────────
do $trg$
declare r record;
begin
  for r in select schema_name::text as s from public.companies order by schema_name loop
    if r.s !~ '^[a-z][a-z0-9_]{2,63}$' then continue; end if;
    execute format('drop trigger if exists stock_low_stock_check on %I.stock', r.s);
    execute format($t$create trigger stock_low_stock_check
                     after insert or update of quantity, reserved_quantity on %1$I.stock
                     for each row execute function %1$I.notify_low_stock()$t$, r.s);
  end loop;
end;
$trg$;

-- ── D. Silent backfill of currently-open alerts ────────────────────────────
do $backfill$
declare r record; n int;
begin
  for r in select schema_name::text as s from public.companies order by schema_name loop
    if r.s !~ '^[a-z][a-z0-9_]{2,63}$' then continue; end if;
    execute format($q$
      insert into %1$I.stock_alerts (product_id, location_id, level, available, threshold)
      select s.product_id, s.location_id,
             case when coalesce(s.quantity, 0) - coalesce(s.reserved_quantity, 0) <= 0 then 'out_of_stock' else 'low_stock' end,
             coalesce(s.quantity, 0) - coalesce(s.reserved_quantity, 0), coalesce(p.low_stock_threshold, 10)
      from %1$I.stock s join %1$I.products p on p.id = s.product_id
      where coalesce(s.quantity, 0) - coalesce(s.reserved_quantity, 0) <= coalesce(p.low_stock_threshold, 10)
      on conflict (product_id, location_id) where resolved_at is null do nothing$q$, r.s);
    get diagnostics n = row_count;
    raise notice '[%] backfilled % open alert(s)', r.s, n;
  end loop;
end;
$backfill$;
