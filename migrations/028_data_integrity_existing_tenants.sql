-- ============================================================================
-- 028 — Data-integrity hardening (EXISTING tenant schemas)
-- ============================================================================
-- Run AFTER 027_data_integrity_template.sql. Idempotent; never deletes data.
--
-- Step A (H6): copies EVERY function that lives in the `template` schema into
--   every tenant schema in public.companies, verbatim (only the schema
--   qualifier / search_path are rewritten), and drops stale overloads of those
--   function names whose signature no longer exists in template. Afterwards
--   md5(pg_get_functiondef) — with the schema name normalised — is identical
--   across template and all tenants (verification query at the bottom).
-- Step B: the same constraint / FK / guard-trigger / index block as 027,
--   applied per tenant (also repairs tenants that were missing FKs).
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

-- ── B. Constraints, FKs, guard triggers, indexes (every tenant) ────────────
do $integrity$
declare
  r       record;
  f       record;
  v_n     bigint;
  v_tbl   regclass;
begin
  for r in select schema_name::text as s from public.companies order by schema_name loop
    raise notice '── data-integrity DDL for schema: %', r.s;

    -- ── 1a. Pre-flight data report (nothing is modified or deleted here) ──
    execute format($q$select count(*) from %1$I.stock
                      where quantity < 0 or reserved_quantity < 0 or in_transit_quantity < 0 or damaged_quantity < 0$q$, r.s) into v_n;
    if v_n > 0 then raise warning '[%] % stock row(s) with a NEGATIVE quantity column — investigate manually', r.s, v_n; end if;
    execute format('select count(*) from %1$I.stock where quantity is null', r.s) into v_n;
    if v_n > 0 then raise warning '[%] % stock row(s) with NULL quantity', r.s, v_n; end if;
    execute format('select count(*) from %1$I.stock where reserved_quantity > quantity', r.s) into v_n;
    if v_n > 0 then raise warning '[%] % stock row(s) where reserved_quantity > quantity (available < 0)', r.s, v_n; end if;
    execute format('select count(*) from %1$I.rack_stock where quantity < 0', r.s) into v_n;
    if v_n > 0 then raise warning '[%] % rack_stock row(s) negative', r.s, v_n; end if;
    execute format('select count(*) from %1$I.bin_stock where quantity < 0', r.s) into v_n;
    if v_n > 0 then raise warning '[%] % bin_stock row(s) negative', r.s, v_n; end if;
    execute format('select count(*) from %1$I.stock_transactions where quantity < 0', r.s) into v_n;
    if v_n > 0 then raise warning '[%] % stock_transactions row(s) with negative quantity', r.s, v_n; end if;

    -- ── 1b. CHECK constraints (C6). Added NOT VALID first so a pre-existing
    -- bad row never aborts the migration or gets silently "fixed"; then
    -- validated only when the data is clean (otherwise a WARNING is raised and
    -- the constraint still guards every new insert/update).
    for f in select * from (values
      ('stock',              'stock_quantity_check',             'check (quantity >= 0)'),
      ('stock',              'stock_reserved_quantity_check',    'check (reserved_quantity >= 0)'),
      ('stock',              'stock_in_transit_quantity_check',  'check (in_transit_quantity >= 0)'),
      ('stock',              'stock_damaged_quantity_check',     'check (damaged_quantity >= 0)'),
      ('stock',              'stock_reserved_le_quantity_check', 'check (reserved_quantity <= quantity)'),
      ('rack_stock',         'rack_stock_quantity_check',        'check (quantity >= 0)'),
      ('bin_stock',          'bin_stock_quantity_check',         'check (quantity >= 0)'),
      ('stock_transactions', 'stock_transactions_quantity_nonneg_check', 'check (quantity >= 0)')
    ) as v(tbl, con, def) loop
      v_tbl := format('%I.%I', r.s, f.tbl)::regclass;
      if not exists (select 1 from pg_constraint where conrelid = v_tbl and conname = f.con) then
        execute format('alter table %s add constraint %I %s not valid', v_tbl, f.con, f.def);
      end if;
      if exists (select 1 from pg_constraint where conrelid = v_tbl and conname = f.con and not convalidated) then
        begin
          execute format('alter table %s validate constraint %I', v_tbl, f.con);
        exception when check_violation then
          raise warning '[%] constraint % left NOT VALID — existing rows violate it (see report above)', r.s, f.con;
        end;
      end if;
    end loop;

    execute format('select count(*) from %1$I.stock where quantity is null', r.s) into v_n;
    if v_n = 0 then
      execute format('alter table %1$I.stock alter column quantity set not null', r.s);
    end if;

    -- ── 1c. Foreign keys: converge every tenant on one canonical set (this
    -- also repairs schemas that were missing FKs). H5 changes vs. before:
    --   stock_transactions.product_id, product_requests.product_id,
    --   transfer_items.product_id            CASCADE -> RESTRICT (history)
    --   product_request_routes.request_id, product_request_status_history.request_id,
    --   transfer_items.transfer_id, transfer_status_history.transfer_id
    --                                        CASCADE -> RESTRICT (history / in-transit)
    -- stock/rack_stock/bin_stock/racks/bins keep CASCADE but are protected by
    -- the guard_stock_row_delete trigger (non-empty rows block the delete).
    for f in select * from (values
      ('admin_users', 'admin_users_location_id_fkey', 'foreign key (location_id) references %1$I.locations(id) on delete set null'),
      ('admin_users', 'admin_users_reports_to_fkey', 'foreign key (reports_to) references %1$I.admin_users(id) on delete set null'),
      ('products', 'products_category_id_fkey', 'foreign key (category_id) references %1$I.categories(id) on delete set null'),
      ('stock', 'stock_product_id_fkey', 'foreign key (product_id) references %1$I.products(id) on delete cascade'),
      ('stock', 'stock_location_id_fkey', 'foreign key (location_id) references %1$I.locations(id) on delete cascade'),
      ('stock_transactions', 'stock_transactions_product_id_fkey', 'foreign key (product_id) references %1$I.products(id) on delete restrict'),
      ('stock_transactions', 'stock_transactions_from_location_id_fkey', 'foreign key (from_location_id) references %1$I.locations(id) on delete set null'),
      ('stock_transactions', 'stock_transactions_to_location_id_fkey', 'foreign key (to_location_id) references %1$I.locations(id) on delete set null'),
      ('stock_transactions', 'stock_transactions_performed_by_fkey', 'foreign key (performed_by) references %1$I.admin_users(id) on delete set null'),
      ('stock_transactions', 'stock_transactions_from_rack_id_fkey', 'foreign key (from_rack_id) references %1$I.racks(id) on delete set null'),
      ('stock_transactions', 'stock_transactions_to_rack_id_fkey', 'foreign key (to_rack_id) references %1$I.racks(id) on delete set null'),
      ('stock_transactions', 'stock_transactions_related_request_id_fkey', 'foreign key (related_request_id) references %1$I.product_requests(id) on delete set null'),
      ('stock_transactions', 'stock_transactions_related_transfer_id_fkey', 'foreign key (related_transfer_id) references %1$I.transfers(id) on delete set null'),
      ('audit_log', 'audit_log_performed_by_fkey', 'foreign key (performed_by) references %1$I.admin_users(id) on delete set null'),
      ('notifications', 'notifications_user_id_fkey', 'foreign key (user_id) references %1$I.admin_users(id) on delete cascade'),
      ('notifications', 'notifications_related_product_id_fkey', 'foreign key (related_product_id) references %1$I.products(id) on delete set null'),
      ('notifications', 'notifications_related_request_id_fkey', 'foreign key (related_request_id) references %1$I.product_requests(id) on delete set null'),
      ('locations', 'locations_cluster_id_fkey', 'foreign key (cluster_id) references %1$I.clusters(id) on delete set null'),
      ('racks', 'racks_location_id_fkey', 'foreign key (location_id) references %1$I.locations(id) on delete cascade'),
      ('rack_stock', 'rack_stock_product_id_fkey', 'foreign key (product_id) references %1$I.products(id) on delete cascade'),
      ('rack_stock', 'rack_stock_rack_id_fkey', 'foreign key (rack_id) references %1$I.racks(id) on delete cascade'),
      ('bins', 'bins_rack_id_fkey', 'foreign key (rack_id) references %1$I.racks(id) on delete cascade'),
      ('bin_stock', 'bin_stock_product_id_fkey', 'foreign key (product_id) references %1$I.products(id) on delete cascade'),
      ('bin_stock', 'bin_stock_bin_id_fkey', 'foreign key (bin_id) references %1$I.bins(id) on delete cascade'),
      ('location_routing_rules', 'location_routing_rules_source_location_id_fkey', 'foreign key (source_location_id) references %1$I.locations(id) on delete cascade'),
      ('location_routing_rules', 'location_routing_rules_target_location_id_fkey', 'foreign key (target_location_id) references %1$I.locations(id) on delete cascade'),
      ('product_requests', 'product_requests_product_id_fkey', 'foreign key (product_id) references %1$I.products(id) on delete restrict'),
      ('product_requests', 'product_requests_requested_by_fkey', 'foreign key (requested_by) references %1$I.admin_users(id) on delete set null'),
      ('product_requests', 'product_requests_source_location_id_fkey', 'foreign key (source_location_id) references %1$I.locations(id) on delete restrict'),
      ('product_requests', 'product_requests_current_target_location_id_fkey', 'foreign key (current_target_location_id) references %1$I.locations(id) on delete set null'),
      ('product_requests', 'product_requests_cancelled_by_fkey', 'foreign key (cancelled_by) references %1$I.admin_users(id) on delete set null'),
      ('product_request_routes', 'product_request_routes_request_id_fkey', 'foreign key (request_id) references %1$I.product_requests(id) on delete restrict'),
      ('product_request_routes', 'product_request_routes_target_location_id_fkey', 'foreign key (target_location_id) references %1$I.locations(id) on delete restrict'),
      ('product_request_routes', 'product_request_routes_decided_by_fkey', 'foreign key (decided_by) references %1$I.admin_users(id) on delete set null'),
      ('product_request_status_history', 'product_request_status_history_request_id_fkey', 'foreign key (request_id) references %1$I.product_requests(id) on delete restrict'),
      ('product_request_status_history', 'product_request_status_history_location_id_fkey', 'foreign key (location_id) references %1$I.locations(id) on delete set null'),
      ('product_request_status_history', 'product_request_status_history_performed_by_fkey', 'foreign key (performed_by) references %1$I.admin_users(id) on delete set null'),
      ('transfers', 'transfers_source_location_id_fkey', 'foreign key (source_location_id) references %1$I.locations(id) on delete restrict'),
      ('transfers', 'transfers_destination_location_id_fkey', 'foreign key (destination_location_id) references %1$I.locations(id) on delete restrict'),
      ('transfers', 'transfers_requested_by_fkey', 'foreign key (requested_by) references %1$I.admin_users(id) on delete set null'),
      ('transfers', 'transfers_approved_by_fkey', 'foreign key (approved_by) references %1$I.admin_users(id) on delete set null'),
      ('transfers', 'transfers_shipped_by_fkey', 'foreign key (shipped_by) references %1$I.admin_users(id) on delete set null'),
      ('transfers', 'transfers_received_by_fkey', 'foreign key (received_by) references %1$I.admin_users(id) on delete set null'),
      ('transfers', 'transfers_rejected_by_fkey', 'foreign key (rejected_by) references %1$I.admin_users(id) on delete set null'),
      ('transfers', 'transfers_cancelled_by_fkey', 'foreign key (cancelled_by) references %1$I.admin_users(id) on delete set null'),
      ('transfers', 'transfers_pending_approver_id_fkey', 'foreign key (pending_approver_id) references %1$I.admin_users(id) on delete set null'),
      ('transfer_items', 'transfer_items_transfer_id_fkey', 'foreign key (transfer_id) references %1$I.transfers(id) on delete restrict'),
      ('transfer_items', 'transfer_items_product_id_fkey', 'foreign key (product_id) references %1$I.products(id) on delete restrict'),
      ('transfer_status_history', 'transfer_status_history_transfer_id_fkey', 'foreign key (transfer_id) references %1$I.transfers(id) on delete restrict'),
      ('transfer_status_history', 'transfer_status_history_performed_by_fkey', 'foreign key (performed_by) references %1$I.admin_users(id) on delete set null'),
      ('cluster_relationships', 'cluster_relationships_source_cluster_id_fkey', 'foreign key (source_cluster_id) references %1$I.clusters(id) on delete cascade'),
      ('cluster_relationships', 'cluster_relationships_target_cluster_id_fkey', 'foreign key (target_cluster_id) references %1$I.clusters(id) on delete cascade')
    ) as v(tbl, con, def) loop
      v_tbl := format('%I.%I', r.s, f.tbl)::regclass;
      -- Idempotent: skip when the constraint already has exactly this definition.
      if exists (
        select 1 from pg_constraint
        where conrelid = v_tbl and conname = f.con and convalidated
          and upper(pg_get_constraintdef(oid)) = upper(format(f.def, r.s))
      ) then
        continue;
      end if;
      begin
        execute format('alter table %s drop constraint if exists %I, add constraint %I %s',
                       v_tbl, f.con, f.con, format(f.def, r.s));
      exception when foreign_key_violation then
        -- Orphaned rows: keep them, add the FK NOT VALID so it guards new
        -- writes, and report so someone can clean up by hand.
        execute format('alter table %s drop constraint if exists %I, add constraint %I %s not valid',
                       v_tbl, f.con, f.con, format(f.def, r.s));
        raise warning '[%] FK % added NOT VALID — orphaned rows exist in %', r.s, f.con, f.tbl;
      end;
    end loop;

    -- ── 1d. Delete guard trigger on stock-holding tables (function defined in
    -- 027 for template; cloned into tenants by 028 before this block runs).
    for f in select * from (values ('stock'), ('rack_stock'), ('bin_stock')) as v(tbl) loop
      execute format('drop trigger if exists %I on %I.%I', f.tbl || '_guard_delete', r.s, f.tbl);
      execute format('create trigger %I before delete on %I.%I for each row execute function %I.guard_stock_row_delete()',
                     f.tbl || '_guard_delete', r.s, f.tbl, r.s);
    end loop;

    -- ── 1e. Indexes on FKs / common filter columns (item 12) ──────────────
    execute format('create index if not exists stock_location_idx on %1$I.stock (location_id)', r.s);
    execute format('create index if not exists stock_transactions_product_created_idx on %1$I.stock_transactions (product_id, created_at desc)', r.s);
    execute format('create index if not exists stock_transactions_created_idx on %1$I.stock_transactions (created_at desc)', r.s);
    execute format('create index if not exists stock_transactions_from_location_idx on %1$I.stock_transactions (from_location_id, created_at desc)', r.s);
    execute format('create index if not exists stock_transactions_to_location_idx on %1$I.stock_transactions (to_location_id, created_at desc)', r.s);
    execute format('create index if not exists stock_transactions_type_created_idx on %1$I.stock_transactions (transaction_type, created_at desc)', r.s);
    execute format('create index if not exists stock_transactions_performed_by_idx on %1$I.stock_transactions (performed_by)', r.s);
    execute format('create index if not exists stock_transactions_request_idx on %1$I.stock_transactions (related_request_id) where related_request_id is not null', r.s);
    execute format('create index if not exists stock_transactions_transfer_idx on %1$I.stock_transactions (related_transfer_id) where related_transfer_id is not null', r.s);
    execute format('create index if not exists audit_log_created_idx on %1$I.audit_log (created_at desc)', r.s);
    execute format('create index if not exists audit_log_table_record_idx on %1$I.audit_log (table_name, record_id)', r.s);
    execute format('create index if not exists audit_log_performed_by_idx on %1$I.audit_log (performed_by)', r.s);
    execute format('create index if not exists product_requests_product_idx on %1$I.product_requests (product_id)', r.s);
    execute format('create index if not exists product_requests_requested_by_idx on %1$I.product_requests (requested_by)', r.s);
    execute format('create index if not exists product_requests_created_idx on %1$I.product_requests (created_at desc)', r.s);
    execute format('create index if not exists product_request_routes_target_idx on %1$I.product_request_routes (target_location_id)', r.s);
    execute format('create index if not exists transfers_requested_by_idx on %1$I.transfers (requested_by)', r.s);
    execute format('create index if not exists transfers_pending_approver_idx on %1$I.transfers (pending_approver_id) where pending_approver_id is not null', r.s);
    execute format('create index if not exists transfers_created_idx on %1$I.transfers (created_at desc)', r.s);
    execute format('create index if not exists transfer_items_product_idx on %1$I.transfer_items (product_id)', r.s);
    execute format('create index if not exists notifications_user_created_idx on %1$I.notifications (user_id, created_at desc)', r.s);
    execute format('create index if not exists notifications_low_stock_dedupe_idx on %1$I.notifications (related_product_id, user_id, created_at desc) where type = ''low_stock''', r.s);
    execute format('create index if not exists products_category_idx on %1$I.products (category_id)', r.s);
    execute format('create index if not exists products_barcode_idx on %1$I.products (barcode) where barcode is not null', r.s);
    execute format('create index if not exists admin_users_location_idx on %1$I.admin_users (location_id)', r.s);
    execute format('create index if not exists admin_users_reports_to_idx on %1$I.admin_users (reports_to)', r.s);
    execute format('create index if not exists locations_cluster_idx on %1$I.locations (cluster_id)', r.s);
    execute format('create index if not exists rack_stock_rack_idx on %1$I.rack_stock (rack_id)', r.s);

    -- ── 1f. Case-insensitive uniqueness (item 12 / item 8). Duplicates are
    -- REPORTED, never deleted — the index is skipped for that schema instead.
    execute format('select count(*) from (select 1 from %1$I.categories group by lower(name) having count(*) > 1) d', r.s) into v_n;
    if v_n > 0 then
      raise warning '[%] % duplicate category name group(s) (case-insensitive) — unique index NOT created; merge/rename them first', r.s, v_n;
    else
      execute format('create unique index if not exists categories_name_lower_key on %1$I.categories (lower(name))', r.s);
    end if;

    execute format('select count(*) from (select 1 from %1$I.admin_users where email is not null group by lower(email) having count(*) > 1) d', r.s) into v_n;
    if v_n > 0 then
      raise warning '[%] % duplicate admin_users email group(s) (case-insensitive) — unique index NOT created', r.s, v_n;
    else
      execute format('create unique index if not exists admin_users_email_lower_key on %1$I.admin_users (lower(email))', r.s);
    end if;
  end loop;
end;
$integrity$;

-- ── Verify (run after applying) ─────────────────────────────────────────────
-- 1. Function bodies identical everywhere (expect variants = 1 for every row):
--   with d as (
--     select n.nspname s, p.proname f,
--            md5(replace(pg_get_functiondef(p.oid), n.nspname, 'SCHEMA')) h
--     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--     where n.nspname in (select schema_name from public.companies union select 'template'))
--   select f, count(distinct h) variants, count(*) schemas from d group by f order by 2 desc, 1;
-- 2. Constraint drift (expect 0 rows):
--   compare pg_constraint names/definitions per schema against template.
