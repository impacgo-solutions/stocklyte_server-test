-- ============================================================================
-- 027 — Data-integrity hardening (TEMPLATE schema)
-- ============================================================================
-- Pair: run this first, then 028_data_integrity_existing_tenants.sql.
-- Covers PENDING_FIXES backend items:
--   C6  CHECK (>= 0) on every stock quantity column (+ reserved <= quantity)
--       and quantity guards INSIDE every stock/request/transfer SQL function
--   H4  reserved_quantity respected by stock-out / transfer / damage / submit /
--       ship / accept; reservations taken only on a row locked FOR UPDATE
--   H5  history / in-transit rows no longer destroyed by ON DELETE CASCADE
--       (RESTRICT on history FKs + guard trigger on stock-holding tables)
--   H6  canonical function versions (028 copies them into every tenant)
--       — includes the 004 cancel-after-accept fix
--   Rack-capacity overfill race (rack row locked while checking capacity)
--   Routing-bootstrap race (advisory xact lock per source location)
--   Low-stock notification de-duplication (24h per product per recipient)
--   Missing indexes; case-insensitive unique category names / user emails
--
-- SAFETY
--   * Idempotent — safe to re-run (CREATE OR REPLACE / IF NOT EXISTS /
--     constraint definitions compared before being re-created).
--   * Never deletes or rewrites data. Pre-flight anomalies (negative stock,
--     reserved > on-hand, duplicate category names, orphaned FK rows) are
--     REPORTED as WARNINGs and the affected constraint is added NOT VALID /
--     the affected unique index skipped, instead of failing or "fixing" rows.
--   * New tenants pick all of this up automatically: tenantProvisioning.js
--     clones template tables (LIKE ... INCLUDING ALL copies checks + indexes),
--     re-adds the FKs listed there (updated to match), clones every function
--     listed in FUNCTION_NAMES (guard_stock_row_delete added) and creates the
--     guard triggers.
-- ============================================================================

-- ── 3. Canonical stock / request / transfer functions (template) ────────────
-- Every function below is the single canonical version. 028 copies each one,
-- verbatim, into every existing tenant schema (and tenantProvisioning.js
-- clones them into every new tenant), so all schemas end up byte-identical.
-- NOTE: function bodies must not contain the word "t-e-m-p-l-a-t-e" except
-- as the schema qualifier — the cloner rewrites every whole-word occurrence.
--
-- Invariants enforced here (C6 / H4):
--   * every quantity argument must be > 0
--   * on-hand outflows (stock_out, transfer_stock, report_damaged_stock,
--     submit_transfer) may only consume AVAILABLE stock = quantity - reserved
--   * a reservation is only ever taken on a row locked FOR UPDATE, after
--     re-checking availability under that lock
--   * in-transit / damaged decrements must be covered, never clamped silently
--   * rack capacity is checked while holding a row lock on the rack

create or replace function template.stock_in_lot(
  p_product_id uuid, p_location_id uuid, p_quantity numeric,
  p_note text default null, p_performed_by uuid default null,
  p_batch_number text default null, p_supplier_name text default null,
  p_expiry_date date default null, p_rack_id uuid default null)
returns json
language plpgsql
security definer
set search_path to 'template', 'public'
as $function$
declare
  v_stock_id      uuid;
  v_new_qty       numeric;
  v_rack_location uuid;
  v_rack_active   boolean;
  v_rack_capacity numeric;
  v_rack_total    numeric;
  v_qty           numeric := round(p_quantity, 3);
begin
  if v_qty is null or v_qty <= 0 then
    raise exception 'Quantity must be greater than zero';
  end if;

  insert into template.stock (product_id, location_id, quantity)
  values (p_product_id, p_location_id, v_qty)
  on conflict (product_id, location_id)
  do update set quantity = round(template.stock.quantity + excluded.quantity, 3)
  returning id, quantity into v_stock_id, v_new_qty;

  if p_rack_id is not null then
    -- Row lock on the rack serialises concurrent fills of the same rack, so
    -- two requests can't both pass the capacity check and overfill it.
    select location_id, is_active, capacity into v_rack_location, v_rack_active, v_rack_capacity
    from template.racks where id = p_rack_id for update;

    if v_rack_location is null then
      raise exception 'Rack not found';
    end if;
    if v_rack_location <> p_location_id then
      raise exception 'Rack does not belong to this location';
    end if;
    if not v_rack_active then
      raise exception 'This rack is inactive and cannot receive stock';
    end if;

    if v_rack_capacity is not null then
      select coalesce(sum(quantity), 0) into v_rack_total from template.rack_stock where rack_id = p_rack_id;
      if v_rack_total + v_qty > v_rack_capacity then
        raise exception 'This rack''s capacity (%) would be exceeded', v_rack_capacity;
      end if;
    end if;

    insert into template.rack_stock (product_id, rack_id, quantity)
    values (p_product_id, p_rack_id, v_qty)
    on conflict (product_id, rack_id)
    do update set quantity = template.rack_stock.quantity + excluded.quantity, updated_at = now();
  end if;

  insert into template.stock_transactions (
    product_id, to_location_id, transaction_type, quantity, note, performed_by,
    batch_number, supplier_name, expiry_date, to_rack_id
  ) values (
    p_product_id, p_location_id, 'in', v_qty, p_note, p_performed_by,
    p_batch_number, p_supplier_name, p_expiry_date, p_rack_id
  );

  return json_build_object('id', v_stock_id, 'quantity', v_new_qty);
end;
$function$;

create or replace function template.stock_out(
  p_product_id uuid, p_location_id uuid, p_quantity numeric,
  p_note text default null, p_performed_by uuid default null, p_rack_id uuid default null)
returns json
language plpgsql
security definer
set search_path to 'template', 'public'
as $function$
declare
  v_stock_id      uuid;
  v_current       numeric;
  v_reserved      numeric;
  v_new_qty       numeric;
  v_rack_location uuid;
  v_rack_qty      numeric;
  v_qty           numeric := round(p_quantity, 3);
begin
  if v_qty is null or v_qty <= 0 then
    raise exception 'Quantity must be greater than zero';
  end if;

  select id, quantity, reserved_quantity into v_stock_id, v_current, v_reserved
  from template.stock
  where product_id = p_product_id and location_id = p_location_id
  for update;

  if not found then
    raise exception 'No stock found for this product/location';
  end if;

  if v_current - v_reserved < v_qty then
    raise exception 'Insufficient available stock. Available: % (on hand %, reserved %)',
      round(greatest(v_current - v_reserved, 0), 3), round(v_current, 3), round(v_reserved, 3);
  end if;

  if p_rack_id is not null then
    select location_id into v_rack_location from template.racks where id = p_rack_id;
    if v_rack_location is null then
      raise exception 'Rack not found';
    end if;
    if v_rack_location <> p_location_id then
      raise exception 'Rack does not belong to this location';
    end if;

    select quantity into v_rack_qty from template.rack_stock
      where product_id = p_product_id and rack_id = p_rack_id
      for update;

    if v_rack_qty is null or v_rack_qty < v_qty then
      raise exception 'Insufficient stock in this rack. Available: %', round(coalesce(v_rack_qty, 0), 3);
    end if;

    update template.rack_stock set quantity = round(v_rack_qty - v_qty, 3), updated_at = now()
      where product_id = p_product_id and rack_id = p_rack_id;
  end if;

  v_new_qty := round(v_current - v_qty, 3);
  update template.stock set quantity = v_new_qty where id = v_stock_id;

  insert into template.stock_transactions (
    product_id, from_location_id, transaction_type, quantity, note, performed_by, from_rack_id
  ) values (
    p_product_id, p_location_id, 'out', v_qty, p_note, p_performed_by, p_rack_id
  );

  return json_build_object('id', v_stock_id, 'quantity', v_new_qty);
end;
$function$;

create or replace function template.transfer_stock(
  p_product_id uuid, p_from_loc uuid, p_to_loc uuid, p_quantity numeric,
  p_note text default null, p_performed_by uuid default null,
  p_from_rack_id uuid default null, p_to_rack_id uuid default null)
returns json
language plpgsql
security definer
set search_path to 'template', 'public'
as $function$
declare
  v_from_stock_id  uuid;
  v_from_current   numeric;
  v_from_reserved  numeric;
  v_from_new       numeric;
  v_to_stock_id    uuid;
  v_to_new         numeric;
  v_rack_location  uuid;
  v_rack_active    boolean;
  v_rack_capacity  numeric;
  v_rack_qty       numeric;
  v_rack_total     numeric;
  v_qty            numeric := round(p_quantity, 3);
begin
  if v_qty is null or v_qty <= 0 then
    raise exception 'Quantity must be greater than zero';
  end if;
  if p_from_loc = p_to_loc then
    raise exception 'Source and destination must differ';
  end if;

  select id, quantity, reserved_quantity into v_from_stock_id, v_from_current, v_from_reserved
  from template.stock
  where product_id = p_product_id and location_id = p_from_loc
  for update;

  if not found then
    raise exception 'No stock found at source location for this product';
  end if;

  if v_from_current - v_from_reserved < v_qty then
    raise exception 'Insufficient available stock. Available: % (on hand %, reserved %)',
      round(greatest(v_from_current - v_from_reserved, 0), 3), round(v_from_current, 3), round(v_from_reserved, 3);
  end if;

  if p_from_rack_id is not null then
    select location_id into v_rack_location from template.racks where id = p_from_rack_id;
    if v_rack_location is null then
      raise exception 'Source rack not found';
    end if;
    if v_rack_location <> p_from_loc then
      raise exception 'Source rack does not belong to the source location';
    end if;

    select quantity into v_rack_qty from template.rack_stock
      where product_id = p_product_id and rack_id = p_from_rack_id
      for update;

    if v_rack_qty is null or v_rack_qty < v_qty then
      raise exception 'Insufficient stock in source rack. Available: %', round(coalesce(v_rack_qty, 0), 3);
    end if;
  end if;

  v_from_new := round(v_from_current - v_qty, 3);
  update template.stock set quantity = v_from_new where id = v_from_stock_id;

  if p_from_rack_id is not null then
    update template.rack_stock set quantity = round(v_rack_qty - v_qty, 3), updated_at = now()
      where product_id = p_product_id and rack_id = p_from_rack_id;
  end if;

  -- Destination stock row first, THEN the destination rack (same lock order
  -- as stock_in_lot and PUT /racks/:id/stock: stock row, then rack row).
  insert into template.stock (product_id, location_id, quantity)
  values (p_product_id, p_to_loc, v_qty)
  on conflict (product_id, location_id)
  do update set quantity = round(template.stock.quantity + excluded.quantity, 3)
  returning id, quantity into v_to_stock_id, v_to_new;

  if p_to_rack_id is not null then
    select location_id, is_active, capacity into v_rack_location, v_rack_active, v_rack_capacity
    from template.racks where id = p_to_rack_id for update;
    if v_rack_location is null then
      raise exception 'Destination rack not found';
    end if;
    if v_rack_location <> p_to_loc then
      raise exception 'Destination rack does not belong to the destination location';
    end if;
    if not v_rack_active then
      raise exception 'The destination rack is inactive and cannot receive stock';
    end if;

    if v_rack_capacity is not null then
      select coalesce(sum(quantity), 0) into v_rack_total from template.rack_stock where rack_id = p_to_rack_id;
      if v_rack_total + v_qty > v_rack_capacity then
        raise exception 'Destination rack''s capacity (%) would be exceeded', v_rack_capacity;
      end if;
    end if;

    insert into template.rack_stock (product_id, rack_id, quantity)
    values (p_product_id, p_to_rack_id, v_qty)
    on conflict (product_id, rack_id)
    do update set quantity = template.rack_stock.quantity + excluded.quantity, updated_at = now();
  end if;

  insert into template.stock_transactions (
    product_id, from_location_id, transaction_type, quantity, note, performed_by, from_rack_id
  ) values (
    p_product_id, p_from_loc, 'transfer', v_qty, p_note, p_performed_by, p_from_rack_id
  );

  insert into template.stock_transactions (
    product_id, to_location_id, transaction_type, quantity, note, performed_by, to_rack_id
  ) values (
    p_product_id, p_to_loc, 'transfer', v_qty, p_note, p_performed_by, p_to_rack_id
  );

  return json_build_object(
    'from_stock_id',  v_from_stock_id,
    'to_stock_id',    v_to_stock_id,
    'quantity',       v_qty,
    'from_remaining', v_from_new,
    'to_new_total',   v_to_new
  );
end;
$function$;

create or replace function template.report_damaged_stock(
  p_product_id uuid, p_location_id uuid, p_quantity numeric, p_performed_by uuid,
  p_note text default null, p_rack_id uuid default null)
returns void
language plpgsql
set search_path to 'template', 'public'
as $function$
declare
  v_quantity      numeric;
  v_reserved      numeric;
  v_rack_location uuid;
  v_rack_qty      numeric;
begin
  if p_quantity is null or p_quantity <= 0 then
    raise exception 'Quantity must be greater than zero';
  end if;

  select quantity, reserved_quantity into v_quantity, v_reserved from template.stock
    where product_id = p_product_id and location_id = p_location_id for update;

  if v_quantity is null or v_quantity - v_reserved < p_quantity then
    raise exception 'Insufficient available stock to report as damaged. Available: %',
      round(greatest(coalesce(v_quantity - v_reserved, 0), 0), 3);
  end if;

  if p_rack_id is not null then
    select location_id into v_rack_location from template.racks where id = p_rack_id;
    if v_rack_location is null then
      raise exception 'Rack not found';
    end if;
    if v_rack_location <> p_location_id then
      raise exception 'Rack does not belong to this location';
    end if;

    select quantity into v_rack_qty from template.rack_stock
      where product_id = p_product_id and rack_id = p_rack_id for update;

    if v_rack_qty is null or v_rack_qty < p_quantity then
      raise exception 'Insufficient stock in this rack to report as damaged. Available: %', round(coalesce(v_rack_qty, 0), 3);
    end if;

    update template.rack_stock set quantity = quantity - p_quantity, updated_at = now()
      where product_id = p_product_id and rack_id = p_rack_id;
  end if;

  update template.stock
    set quantity = quantity - p_quantity, damaged_quantity = damaged_quantity + p_quantity
    where product_id = p_product_id and location_id = p_location_id;

  insert into template.stock_transactions (product_id, from_location_id, transaction_type, quantity, note, performed_by, from_rack_id)
  values (p_product_id, p_location_id, 'damage', p_quantity, p_note, p_performed_by, p_rack_id);
end;
$function$;

create or replace function template.restore_damaged_stock(
  p_product_id uuid, p_location_id uuid, p_quantity numeric, p_performed_by uuid,
  p_note text default null, p_rack_id uuid default null)
returns void
language plpgsql
set search_path to 'template', 'public'
as $function$
declare
  v_damaged       numeric;
  v_rack_location uuid;
  v_rack_active   boolean;
  v_rack_capacity numeric;
  v_rack_total    numeric;
begin
  if p_quantity is null or p_quantity <= 0 then
    raise exception 'Quantity must be greater than zero';
  end if;

  select damaged_quantity into v_damaged from template.stock
    where product_id = p_product_id and location_id = p_location_id for update;

  if v_damaged is null or v_damaged < p_quantity then
    raise exception 'Insufficient damaged stock to restore. Damaged: %', round(coalesce(v_damaged, 0), 3);
  end if;

  -- On-hand is credited BEFORE the rack allocation grows, so the
  -- allocation guard (rack allocations <= on-hand, migrations/031) holds.
  update template.stock
    set quantity = quantity + p_quantity, damaged_quantity = damaged_quantity - p_quantity
    where product_id = p_product_id and location_id = p_location_id;

  if p_rack_id is not null then
    select location_id, is_active, capacity into v_rack_location, v_rack_active, v_rack_capacity
    from template.racks where id = p_rack_id for update;
    if v_rack_location is null then
      raise exception 'Rack not found';
    end if;
    if v_rack_location <> p_location_id then
      raise exception 'Rack does not belong to this location';
    end if;
    if not v_rack_active then
      raise exception 'This rack is inactive and cannot receive stock';
    end if;

    if v_rack_capacity is not null then
      select coalesce(sum(quantity), 0) into v_rack_total from template.rack_stock where rack_id = p_rack_id;
      if v_rack_total + p_quantity > v_rack_capacity then
        raise exception 'This rack''s capacity (%) would be exceeded', v_rack_capacity;
      end if;
    end if;

    insert into template.rack_stock (product_id, rack_id, quantity)
    values (p_product_id, p_rack_id, p_quantity)
    on conflict (product_id, rack_id)
    do update set quantity = template.rack_stock.quantity + excluded.quantity, updated_at = now();
  end if;

  insert into template.stock_transactions (product_id, to_location_id, transaction_type, quantity, note, performed_by, to_rack_id)
  values (p_product_id, p_location_id, 'damage_restore', p_quantity, p_note, p_performed_by, p_rack_id);
end;
$function$;

create or replace function template.writeoff_damaged_stock(
  p_product_id uuid, p_location_id uuid, p_quantity numeric, p_performed_by uuid, p_note text default null)
returns void
language plpgsql
set search_path to 'template', 'public'
as $function$
declare
  v_damaged numeric;
begin
  if p_quantity is null or p_quantity <= 0 then
    raise exception 'Quantity must be greater than zero';
  end if;

  select damaged_quantity into v_damaged from template.stock
    where product_id = p_product_id and location_id = p_location_id for update;

  if v_damaged is null or v_damaged < p_quantity then
    raise exception 'Insufficient damaged stock to write off. Damaged: %', round(coalesce(v_damaged, 0), 3);
  end if;

  update template.stock
    set damaged_quantity = damaged_quantity - p_quantity
    where product_id = p_product_id and location_id = p_location_id;

  insert into template.stock_transactions (product_id, from_location_id, transaction_type, quantity, note, performed_by)
  values (p_product_id, p_location_id, 'damage_writeoff', p_quantity, p_note, p_performed_by);
end;
$function$;

-- Routing: generate_routing_sequence() and the bootstrap inside
-- next_eligible_location() both take a transaction-scoped advisory lock keyed
-- on the source location, so two concurrent first-time requests from the same
-- source (or a request racing an admin "regenerate") can no longer both
-- delete+insert rules and collide on the (source, target) unique key.
create or replace function template.generate_routing_sequence(p_source_location_id uuid)
returns table(out_target_location_id uuid, out_priority integer, out_distance_km numeric)
language plpgsql
set search_path to 'template', 'public'
as $function$
declare
  v_src_lat numeric;
  v_src_lng numeric;
  v_src_cluster_id uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('stocklyte.routing:' || p_source_location_id::text, 0));

  select latitude, longitude, cluster_id into v_src_lat, v_src_lng, v_src_cluster_id
  from template.locations where id = p_source_location_id;

  if v_src_lat is null or v_src_lng is null then
    return;
  end if;

  delete from template.location_routing_rules where source_location_id = p_source_location_id;

  return query
    with ranked as (
      select
        l.id as target_id,
        (6371 * acos(least(1, greatest(-1,
          cos(radians(v_src_lat)) * cos(radians(l.latitude)) * cos(radians(l.longitude) - radians(v_src_lng))
          + sin(radians(v_src_lat)) * sin(radians(l.latitude))
        ))))::numeric as dist
      from template.locations l
      where l.is_active = true
        and l.id <> p_source_location_id
        and l.latitude is not null and l.longitude is not null
        and (
          v_src_cluster_id is null
          or l.cluster_id is null
          or l.cluster_id = v_src_cluster_id
          or exists (
            select 1 from template.cluster_relationships cr
            where cr.source_cluster_id = v_src_cluster_id
              and cr.target_cluster_id = l.cluster_id
              and cr.allow_product_requests = true
              and cr.is_active = true
          )
        )
    ),
    inserted as (
      insert into template.location_routing_rules (source_location_id, target_location_id, priority, distance_km, distance_source)
      select p_source_location_id, target_id, row_number() over (order by dist asc)::int, dist, 'auto'
      from ranked
      returning target_location_id, priority
    )
    select i.target_location_id, i.priority, r.dist
    from inserted i
    join ranked r on r.target_id = i.target_location_id
    order by i.priority asc;
end;
$function$;

create or replace function template.next_eligible_location(
  p_source_location_id uuid, p_exclude_location_ids uuid[], p_product_id uuid, p_quantity numeric)
returns table(location_id uuid, distance_km numeric, distance_source text)
language plpgsql
set search_path to 'template', 'public'
as $function$
declare
  v_src_lat numeric;
  v_src_lng numeric;
  v_src_cluster_id uuid;
  v_has_rules boolean;
begin
  select latitude, longitude, cluster_id into v_src_lat, v_src_lng, v_src_cluster_id
  from template.locations where id = p_source_location_id;

  -- Auto-bootstrap only when this source has zero rules. Lock, then re-check:
  -- a concurrent caller that bootstrapped first is visible after the lock.
  select exists(select 1 from template.location_routing_rules where source_location_id = p_source_location_id) into v_has_rules;
  if not v_has_rules then
    perform pg_advisory_xact_lock(hashtextextended('stocklyte.routing:' || p_source_location_id::text, 0));
    select exists(select 1 from template.location_routing_rules where source_location_id = p_source_location_id) into v_has_rules;
    if not v_has_rules then
      perform template.generate_routing_sequence(p_source_location_id);
    end if;
  end if;

  return query
    select r.target_location_id,
      case when v_src_lat is not null and v_src_lng is not null and l.latitude is not null and l.longitude is not null
        then (6371 * acos(least(1, greatest(-1,
          cos(radians(v_src_lat)) * cos(radians(l.latitude)) * cos(radians(l.longitude) - radians(v_src_lng))
          + sin(radians(v_src_lat)) * sin(radians(l.latitude))
        ))))::numeric
        else r.distance_km
      end as distance_km,
      case when v_src_lat is not null and v_src_lng is not null and l.latitude is not null and l.longitude is not null
        then 'auto'
        else coalesce(r.distance_source, 'manual')
      end as distance_source
    from template.location_routing_rules r
    join template.locations l on l.id = r.target_location_id
    where r.source_location_id = p_source_location_id
      and r.is_active = true
      and l.is_active = true
      and not (r.target_location_id = any (p_exclude_location_ids))
      and exists (
        select 1 from template.stock s
        where s.product_id = p_product_id and s.location_id = r.target_location_id
          and coalesce(s.quantity - s.reserved_quantity, 0) >= p_quantity
      )
    order by r.priority asc
    limit 1;

  if found then
    return;
  end if;

  if v_src_lat is not null and v_src_lng is not null then
    return query
      select l.id,
        (6371 * acos(least(1, greatest(-1,
          cos(radians(v_src_lat)) * cos(radians(l.latitude)) * cos(radians(l.longitude) - radians(v_src_lng))
          + sin(radians(v_src_lat)) * sin(radians(l.latitude))
        ))))::numeric as distance_km,
        'auto'::text as distance_source
      from template.locations l
      where l.is_active = true
        and l.id <> p_source_location_id
        and l.latitude is not null and l.longitude is not null
        and not (l.id = any (p_exclude_location_ids))
        and (
          v_src_cluster_id is null
          or l.cluster_id is null
          or l.cluster_id = v_src_cluster_id
          or exists (
            select 1 from template.cluster_relationships cr
            where cr.source_cluster_id = v_src_cluster_id
              and cr.target_cluster_id = l.cluster_id
              and cr.allow_product_requests = true
              and cr.is_active = true
          )
        )
        and exists (
          select 1 from template.stock s
          where s.product_id = p_product_id and s.location_id = l.id
            and coalesce(s.quantity - s.reserved_quantity, 0) >= p_quantity
        )
      order by distance_km asc
      limit 1;

    if found then
      return;
    end if;
  end if;

  return query
    select l.id, null::numeric, 'auto'::text
    from template.locations l
    where l.is_active = true
      and l.id <> p_source_location_id
      and not (l.id = any (p_exclude_location_ids))
      and (
        v_src_cluster_id is null
        or l.cluster_id is null
        or l.cluster_id = v_src_cluster_id
        or exists (
          select 1 from template.cluster_relationships cr
          where cr.source_cluster_id = v_src_cluster_id
            and cr.target_cluster_id = l.cluster_id
            and cr.allow_product_requests = true
            and cr.is_active = true
        )
      )
      and exists (
        select 1 from template.stock s
        where s.product_id = p_product_id and s.location_id = l.id
          and coalesce(s.quantity - s.reserved_quantity, 0) >= p_quantity
      )
    order by l.created_at asc
    limit 1;
end;
$function$;

-- H4: the target's stock row is locked FOR UPDATE and availability re-checked
-- under the lock before reserving. If a concurrent request took the stock
-- between next_eligible_location()'s unlocked look and our lock, that target
-- is skipped and the next eligible one is tried.
create or replace function template.create_product_request(
  p_product_id uuid, p_source_location_id uuid, p_quantity numeric, p_requested_by uuid, p_note text default null)
returns uuid
language plpgsql
set search_path to 'template', 'public'
as $function$
declare
  v_request_id uuid;
  v_target uuid;
  v_distance numeric;
  v_distance_source text;
  v_tried uuid[] := array[p_source_location_id];
  v_qty numeric;
  v_reserved numeric;
begin
  if p_quantity is null or p_quantity <= 0 then
    raise exception 'Quantity must be greater than zero';
  end if;

  loop
    select location_id, distance_km, distance_source into v_target, v_distance, v_distance_source
    from template.next_eligible_location(p_source_location_id, v_tried, p_product_id, p_quantity);

    exit when v_target is null;

    select quantity, reserved_quantity into v_qty, v_reserved from template.stock
      where product_id = p_product_id and location_id = v_target
      for update;

    exit when v_qty is not null and v_qty - v_reserved >= p_quantity;

    v_tried := v_tried || v_target;
  end loop;

  if v_target is null then
    raise exception 'No eligible destination location currently has enough stock to fulfill this request';
  end if;

  insert into template.product_requests
    (product_id, requested_by, source_location_id, quantity, status, current_target_location_id, note)
  values
    (p_product_id, p_requested_by, p_source_location_id, p_quantity, 'assigned', v_target, p_note)
  returning id into v_request_id;

  insert into template.product_request_routes (request_id, sequence_no, target_location_id, distance_km, distance_source, status)
  values (v_request_id, 1, v_target, v_distance, coalesce(v_distance_source, 'auto'), 'pending');

  insert into template.product_request_status_history (request_id, from_status, to_status, location_id, performed_by, note)
  values (v_request_id, null, 'requested', p_source_location_id, p_requested_by, p_note);

  insert into template.product_request_status_history (request_id, from_status, to_status, location_id, performed_by)
  values (v_request_id, 'requested', 'assigned', v_target, p_requested_by);

  update template.stock
    set reserved_quantity = reserved_quantity + p_quantity
    where product_id = p_product_id and location_id = v_target;

  return v_request_id;
end;
$function$;

create or replace function template.reject_product_request(p_request_id uuid, p_decided_by uuid, p_note text default null)
returns text
language plpgsql
set search_path to 'template', 'public'
as $function$
declare
  v_req record;
  v_route record;
  v_next_target uuid;
  v_next_distance numeric;
  v_next_distance_source text;
  v_tried uuid[];
  v_qty numeric;
  v_reserved numeric;
begin
  select * into v_req from template.product_requests where id = p_request_id for update;
  if v_req is null then
    raise exception 'Request not found';
  end if;
  if v_req.status not in ('assigned') then
    raise exception 'Request is not awaiting a decision (current status: %)', v_req.status;
  end if;

  select * into v_route from template.product_request_routes
    where request_id = p_request_id and target_location_id = v_req.current_target_location_id and status = 'pending'
    for update;
  if v_route is null then
    raise exception 'No pending decision found for this request';
  end if;

  update template.product_request_routes
    set status = 'rejected', decided_by = p_decided_by, decision_note = p_note, decided_at = now()
    where id = v_route.id;

  update template.stock
    set reserved_quantity = greatest(0, reserved_quantity - v_req.quantity)
    where product_id = v_req.product_id and location_id = v_req.current_target_location_id;

  insert into template.product_request_status_history (request_id, from_status, to_status, location_id, performed_by, note)
  values (p_request_id, 'assigned', 'rejected', v_req.current_target_location_id, p_decided_by, p_note);

  select array_agg(target_location_id) into v_tried from template.product_request_routes where request_id = p_request_id;
  v_tried := v_tried || v_req.source_location_id;

  loop
    select location_id, distance_km, distance_source into v_next_target, v_next_distance, v_next_distance_source
    from template.next_eligible_location(v_req.source_location_id, v_tried, v_req.product_id, v_req.quantity);

    exit when v_next_target is null;

    select quantity, reserved_quantity into v_qty, v_reserved from template.stock
      where product_id = v_req.product_id and location_id = v_next_target
      for update;

    exit when v_qty is not null and v_qty - v_reserved >= v_req.quantity;

    v_tried := v_tried || v_next_target;
  end loop;

  if v_next_target is null then
    update template.product_requests
      set status = 'exhausted', current_target_location_id = null, updated_at = now(), resolved_at = now()
      where id = p_request_id;

    insert into template.product_request_status_history (request_id, from_status, to_status, performed_by)
    values (p_request_id, 'rejected', 'exhausted', p_decided_by);

    return 'exhausted';
  end if;

  insert into template.product_request_routes (request_id, sequence_no, target_location_id, distance_km, distance_source, status)
  values (
    p_request_id,
    (select coalesce(max(sequence_no), 0) + 1 from template.product_request_routes where request_id = p_request_id),
    v_next_target, v_next_distance, coalesce(v_next_distance_source, 'auto'), 'pending'
  );

  update template.product_requests
    set status = 'assigned', current_target_location_id = v_next_target, updated_at = now()
    where id = p_request_id;

  insert into template.product_request_status_history (request_id, from_status, to_status, location_id, performed_by)
  values (p_request_id, 'rejected', 'escalated', v_next_target, p_decided_by);

  insert into template.product_request_status_history (request_id, from_status, to_status, location_id, performed_by)
  values (p_request_id, 'escalated', 'assigned', v_next_target, p_decided_by);

  update template.stock
    set reserved_quantity = reserved_quantity + v_req.quantity
    where product_id = v_req.product_id and location_id = v_next_target;

  return 'escalated';
end;
$function$;

create or replace function template.accept_product_request(p_request_id uuid, p_decided_by uuid, p_note text default null)
returns void
language plpgsql
set search_path to 'template', 'public'
as $function$
declare
  v_req record;
  v_route record;
  v_qty numeric;
  v_reserved numeric;
  v_own_reserved numeric;
begin
  select * into v_req from template.product_requests where id = p_request_id for update;
  if v_req is null then
    raise exception 'Request not found';
  end if;
  if v_req.status <> 'assigned' then
    raise exception 'Request is not awaiting a decision (current status: %)', v_req.status;
  end if;

  select * into v_route from template.product_request_routes
    where request_id = p_request_id and target_location_id = v_req.current_target_location_id and status = 'pending'
    for update;
  if v_route is null then
    raise exception 'No pending decision found for this request';
  end if;

  select quantity, reserved_quantity into v_qty, v_reserved from template.stock
    where product_id = v_req.product_id and location_id = v_req.current_target_location_id
    for update;

  -- This request's own reservation is part of reserved_quantity; everything
  -- else reserved there belongs to other requests/transfers and stays covered.
  v_own_reserved := least(coalesce(v_reserved, 0), v_req.quantity);
  if v_qty is null or v_qty - (v_reserved - v_own_reserved) < v_req.quantity then
    raise exception 'Insufficient available stock at the accepting location to fulfil this request';
  end if;

  update template.stock
    set quantity = quantity - v_req.quantity,
        reserved_quantity = reserved_quantity - v_own_reserved
    where product_id = v_req.product_id and location_id = v_req.current_target_location_id;

  insert into template.stock (product_id, location_id, in_transit_quantity)
  values (v_req.product_id, v_req.source_location_id, v_req.quantity)
  on conflict (product_id, location_id) do update
    set in_transit_quantity = template.stock.in_transit_quantity + excluded.in_transit_quantity;

  insert into template.stock_transactions
    (product_id, from_location_id, to_location_id, transaction_type, quantity, note, performed_by, related_request_id)
  values
    (v_req.product_id, v_req.current_target_location_id, v_req.source_location_id, 'transfer', v_req.quantity,
     coalesce(p_note, 'Product request fulfilment — in transit'), p_decided_by, p_request_id);

  update template.product_request_routes
    set status = 'accepted', decided_by = p_decided_by, decision_note = p_note, decided_at = now()
    where id = v_route.id;

  update template.product_requests
    set status = 'accepted', updated_at = now()
    where id = p_request_id;

  insert into template.product_request_status_history (request_id, from_status, to_status, location_id, performed_by, note)
  values (p_request_id, 'assigned', 'accepted', v_req.current_target_location_id, p_decided_by, p_note);
end;
$function$;

create or replace function template.receive_product_request(p_request_id uuid, p_received_by uuid)
returns void
language plpgsql
set search_path to 'template', 'public'
as $function$
declare
  v_req record;
  v_in_transit numeric;
begin
  select * into v_req from template.product_requests where id = p_request_id for update;
  if v_req is null then
    raise exception 'Request not found';
  end if;
  if v_req.status <> 'accepted' then
    raise exception 'Request has not been accepted yet (current status: %)', v_req.status;
  end if;

  select in_transit_quantity into v_in_transit from template.stock
    where product_id = v_req.product_id and location_id = v_req.source_location_id
    for update;
  if v_in_transit is null or v_in_transit < v_req.quantity then
    raise exception 'In-transit stock for this request is missing (in transit: %, expected: %) — contact an administrator',
      round(coalesce(v_in_transit, 0), 3), round(v_req.quantity, 3);
  end if;

  update template.stock
    set quantity = quantity + v_req.quantity,
        in_transit_quantity = in_transit_quantity - v_req.quantity
    where product_id = v_req.product_id and location_id = v_req.source_location_id;

  update template.product_requests
    set status = 'fulfilled', updated_at = now(), resolved_at = now()
    where id = p_request_id;

  insert into template.product_request_status_history (request_id, from_status, to_status, location_id, performed_by)
  values (p_request_id, 'accepted', 'fulfilled', v_req.source_location_id, p_received_by);
end;
$function$;

-- Includes the 004 cancel-after-accept fix (stock returned to the accepting
-- location, phantom in-transit removed at the requester).
create or replace function template.cancel_product_request(p_request_id uuid, p_cancelled_by uuid, p_reason text default null)
returns void
language plpgsql
set search_path to 'template', 'public'
as $function$
declare
  v_req record;
  v_in_transit numeric;
begin
  select * into v_req from template.product_requests where id = p_request_id for update;
  if v_req is null then
    raise exception 'Request not found';
  end if;
  if v_req.status in ('fulfilled', 'exhausted', 'cancelled') then
    raise exception 'Request is already finalized (status: %)', v_req.status;
  end if;

  if v_req.status = 'assigned' and v_req.current_target_location_id is not null then
    -- Awaiting a decision: release the reservation on the target.
    update template.stock
      set reserved_quantity = greatest(0, reserved_quantity - v_req.quantity)
      where product_id = v_req.product_id and location_id = v_req.current_target_location_id;

    update template.product_request_routes
      set status = 'rejected', decided_by = p_cancelled_by,
          decision_note = coalesce(p_reason, 'Cancelled by requester'), decided_at = now()
      where request_id = p_request_id and target_location_id = v_req.current_target_location_id and status = 'pending';

  elsif v_req.status = 'accepted' and v_req.current_target_location_id is not null then
    -- Accepted: reverse the stock movement the accept created.
    select in_transit_quantity into v_in_transit from template.stock
      where product_id = v_req.product_id and location_id = v_req.source_location_id
      for update;
    if v_in_transit is null or v_in_transit < v_req.quantity then
      raise exception 'In-transit stock for this request is missing (in transit: %, expected: %) — contact an administrator',
        round(coalesce(v_in_transit, 0), 3), round(v_req.quantity, 3);
    end if;

    update template.stock
      set in_transit_quantity = in_transit_quantity - v_req.quantity
      where product_id = v_req.product_id and location_id = v_req.source_location_id;

    update template.stock
      set quantity = quantity + v_req.quantity
      where product_id = v_req.product_id and location_id = v_req.current_target_location_id;

    insert into template.stock_transactions
      (product_id, from_location_id, to_location_id, transaction_type, quantity, note, performed_by, related_request_id)
    values
      (v_req.product_id, v_req.source_location_id, v_req.current_target_location_id, 'transfer', v_req.quantity,
       coalesce(p_reason, 'Request cancelled after acceptance — stock returned'), p_cancelled_by, p_request_id);
  end if;

  update template.product_requests
    set status = 'cancelled', cancelled_by = p_cancelled_by, cancelled_reason = p_reason,
        updated_at = now(), resolved_at = now()
    where id = p_request_id;

  insert into template.product_request_status_history (request_id, from_status, to_status, performed_by, note)
  values (p_request_id, v_req.status, 'cancelled', p_cancelled_by, p_reason);
end;
$function$;

create or replace function template.submit_transfer(p_transfer_id uuid, p_performed_by uuid, p_note text default null)
returns void
language plpgsql
set search_path to 'template', 'public'
as $function$
declare
  v_transfer record;
  v_item record;
  v_qty numeric;
  v_reserved numeric;
  v_submitter_role text;
  v_submitter_reports_to uuid;
  v_warehouse_manager_id uuid;
begin
  select * into v_transfer from template.transfers where id = p_transfer_id for update;
  if v_transfer is null then
    raise exception 'Transfer not found';
  end if;
  if v_transfer.status <> 'draft' then
    raise exception 'Transfer is not a draft (current status: %)', v_transfer.status;
  end if;

  if not exists (select 1 from template.transfer_items where transfer_id = p_transfer_id) then
    raise exception 'Cannot submit a transfer with no line items';
  end if;

  -- Lock in a stable order (product_id) so two submits from the same source
  -- can't deadlock on each other's stock rows.
  for v_item in select * from template.transfer_items where transfer_id = p_transfer_id order by product_id loop
    select quantity, reserved_quantity into v_qty, v_reserved from template.stock
      where product_id = v_item.product_id and location_id = v_transfer.source_location_id
      for update;

    if v_qty is null or v_qty - v_reserved < v_item.quantity then
      raise exception 'Insufficient available stock at the source location for one or more products';
    end if;
  end loop;

  for v_item in select * from template.transfer_items where transfer_id = p_transfer_id loop
    update template.stock
      set reserved_quantity = reserved_quantity + v_item.quantity
      where product_id = v_item.product_id and location_id = v_transfer.source_location_id;
  end loop;

  update template.transfers
    set status = 'requested', updated_at = now()
    where id = p_transfer_id;

  insert into template.transfer_status_history (transfer_id, from_status, to_status, performed_by, note)
  values (p_transfer_id, 'draft', 'requested', p_performed_by, p_note);

  -- Hierarchy-based approval routing, rooted at the SOURCE warehouse's chain
  -- of command. The route layer guarantees a non-admin caller is based at the
  -- source warehouse.
  select role, reports_to into v_submitter_role, v_submitter_reports_to
  from template.admin_users where id = p_performed_by;

  select id into v_warehouse_manager_id
  from template.admin_users
  where role = 'manager' and location_id = v_transfer.source_location_id and is_active = true
  order by created_at asc
  limit 1;

  if v_submitter_role = 'admin' then
    update template.transfers set approval_level = 'auto' where id = p_transfer_id;
    perform template.approve_transfer(p_transfer_id, p_performed_by, coalesce(p_note, 'Auto-approved — submitted by tenant admin'));
    perform template.ship_transfer(p_transfer_id, p_performed_by, coalesce(p_note, 'Auto-approved and shipped — submitted by tenant admin'));

  elsif v_submitter_role = 'manager' then
    if v_submitter_reports_to is not null then
      update template.transfers
        set pending_approver_id = v_submitter_reports_to, approval_level = 'head'
        where id = p_transfer_id;
    else
      update template.transfers set approval_level = 'auto' where id = p_transfer_id;
      perform template.approve_transfer(p_transfer_id, p_performed_by, coalesce(p_note, 'Auto-approved — no senior approver configured'));
      perform template.ship_transfer(p_transfer_id, p_performed_by, coalesce(p_note, 'Auto-approved and shipped — no senior approver configured'));
    end if;

  else
    if v_warehouse_manager_id is null then
      raise exception 'No manager is configured for the source warehouse — an admin must assign one before this transfer can be submitted';
    end if;
    update template.transfers
      set pending_approver_id = v_warehouse_manager_id, approval_level = 'manager'
      where id = p_transfer_id;
  end if;
end;
$function$;

create or replace function template.ship_transfer(p_transfer_id uuid, p_performed_by uuid, p_note text default null)
returns void
language plpgsql
set search_path to 'template', 'public'
as $function$
declare
  v_transfer record;
  v_item record;
  v_qty numeric;
  v_reserved numeric;
  v_own_reserved numeric;
begin
  select * into v_transfer from template.transfers where id = p_transfer_id for update;
  if v_transfer is null then
    raise exception 'Transfer not found';
  end if;
  if v_transfer.status <> 'approved' then
    raise exception 'Transfer is not approved yet (current status: %)', v_transfer.status;
  end if;

  for v_item in select * from template.transfer_items where transfer_id = p_transfer_id order by product_id loop
    select quantity, reserved_quantity into v_qty, v_reserved from template.stock
      where product_id = v_item.product_id and location_id = v_transfer.source_location_id
      for update;

    -- This transfer's own reservation (taken at submit) is part of
    -- reserved_quantity; other holders' reservations must stay covered.
    v_own_reserved := least(coalesce(v_reserved, 0), v_item.quantity);
    if v_qty is null or v_qty - (v_reserved - v_own_reserved) < v_item.quantity then
      raise exception 'Insufficient available stock at the source location to ship one or more products';
    end if;
  end loop;

  for v_item in select * from template.transfer_items where transfer_id = p_transfer_id loop
    update template.stock
      set quantity = quantity - v_item.quantity,
          reserved_quantity = reserved_quantity - least(reserved_quantity, v_item.quantity)
      where product_id = v_item.product_id and location_id = v_transfer.source_location_id;

    insert into template.stock (product_id, location_id, in_transit_quantity)
    values (v_item.product_id, v_transfer.destination_location_id, v_item.quantity)
    on conflict (product_id, location_id) do update
      set in_transit_quantity = template.stock.in_transit_quantity + excluded.in_transit_quantity;

    insert into template.stock_transactions
      (product_id, from_location_id, to_location_id, transaction_type, quantity, note, performed_by, related_transfer_id)
    values
      (v_item.product_id, v_transfer.source_location_id, v_transfer.destination_location_id, 'transfer', v_item.quantity,
       coalesce(p_note, 'Transfer ' || v_transfer.transfer_number || ' — in transit'), p_performed_by, p_transfer_id);
  end loop;

  update template.transfers
    set status = 'in_transit', shipped_by = p_performed_by, shipped_at = now(), updated_at = now()
    where id = p_transfer_id;

  insert into template.transfer_status_history (transfer_id, from_status, to_status, performed_by, note)
  values (p_transfer_id, 'approved', 'in_transit', p_performed_by, p_note);
end;
$function$;

create or replace function template.receive_transfer(p_transfer_id uuid, p_performed_by uuid, p_note text default null)
returns void
language plpgsql
set search_path to 'template', 'public'
as $function$
declare
  v_transfer record;
  v_item record;
  v_in_transit numeric;
begin
  select * into v_transfer from template.transfers where id = p_transfer_id for update;
  if v_transfer is null then
    raise exception 'Transfer not found';
  end if;
  if v_transfer.status <> 'in_transit' then
    raise exception 'Transfer has not been shipped yet (current status: %)', v_transfer.status;
  end if;

  for v_item in select * from template.transfer_items where transfer_id = p_transfer_id order by product_id loop
    select in_transit_quantity into v_in_transit from template.stock
      where product_id = v_item.product_id and location_id = v_transfer.destination_location_id
      for update;
    if v_in_transit is null or v_in_transit < v_item.quantity then
      raise exception 'In-transit stock for this transfer is missing (in transit: %, expected: %) — contact an administrator',
        round(coalesce(v_in_transit, 0), 3), round(v_item.quantity, 3);
    end if;

    update template.stock
      set quantity = quantity + v_item.quantity,
          in_transit_quantity = in_transit_quantity - v_item.quantity
      where product_id = v_item.product_id and location_id = v_transfer.destination_location_id;
  end loop;

  update template.transfers
    set status = 'received', received_by = p_performed_by, received_at = now(),
        updated_at = now(), resolved_at = now()
    where id = p_transfer_id;

  insert into template.transfer_status_history (transfer_id, from_status, to_status, performed_by, note)
  values (p_transfer_id, 'in_transit', 'received', p_performed_by, p_note);
end;
$function$;

-- Low-stock notifications: the trigger already only fires when a stock row
-- CROSSES the threshold; additionally, a recipient is not re-notified about
-- the same product within 24h (stops spam when stock oscillates around the
-- threshold, or several warehouses cross at once). A NULL threshold means the
-- product uses the column default (10), consistent with the API.
create or replace function template.notify_low_stock()
returns trigger
language plpgsql
security definer
set search_path to 'template', 'public'
as $function$
declare
  v_threshold numeric;
  v_product_name text;
  v_location_name text;
begin
  select coalesce(low_stock_threshold, 10), name into v_threshold, v_product_name
  from template.products where id = new.product_id;

  if v_threshold is null then
    return new;
  end if;

  if new.quantity <= v_threshold
     and (tg_op = 'INSERT' or old.quantity is null or old.quantity > v_threshold) then
    select name into v_location_name from template.locations where id = new.location_id;

    insert into template.notifications (user_id, title, body, type, related_product_id)
    select u.id, 'Low Stock Alert',
      v_product_name || ' is running low' || coalesce(' at ' || v_location_name, '')
        || ' (' || round(new.quantity, 3) || ' units remaining)',
      'low_stock', new.product_id
    from template.admin_users u
    where u.role in ('admin', 'manager') and u.is_active
      and not exists (
        select 1 from template.notifications n
        where n.user_id = u.id
          and n.type = 'low_stock'
          and n.related_product_id = new.product_id
          and n.created_at > now() - interval '24 hours'
      );
  end if;
  return new;
end;
$function$;

-- H5: stock / rack_stock / bin_stock rows still cascade away when their
-- location / product / rack / bin is deleted — but only when EMPTY. A row
-- still holding on-hand, reserved, in-transit or damaged units blocks the
-- delete with SQLSTATE 23503 (foreign_key_violation), which the API's delete
-- handlers already turn into a friendly 409.
create or replace function template.guard_stock_row_delete()
returns trigger
language plpgsql
set search_path to 'template', 'public'
as $function$
begin
  if tg_table_name = 'stock' then
    if coalesce(old.quantity, 0) <> 0 or old.reserved_quantity <> 0
       or old.in_transit_quantity <> 0 or old.damaged_quantity <> 0 then
      raise exception 'Cannot delete: stock is still held here (on hand %, reserved %, in transit %, damaged %)',
        old.quantity, old.reserved_quantity, old.in_transit_quantity, old.damaged_quantity
        using errcode = '23503';
    end if;
  elsif coalesce(old.quantity, 0) <> 0 then
    raise exception 'Cannot delete: % still holds % unit(s) of a product', tg_table_name, old.quantity
      using errcode = '23503';
  end if;
  return old;
end;
$function$;

-- ── 1/2. Constraints, FKs, guard triggers, indexes (template) ─────────────
do $integrity$
declare
  r       record;
  f       record;
  v_n     bigint;
  v_tbl   regclass;
begin
  for r in select 'template'::text as s loop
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
