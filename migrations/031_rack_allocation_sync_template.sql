-- ============================================================================
-- 031 — Rack/bin allocation drift fix (TEMPLATE schema)
-- ============================================================================
-- Pair: run this first, then 032_rack_allocation_sync_existing_tenants.sql.
--
-- Problem: rack_stock / bin_stock are a placement breakdown of a location's
-- on-hand stock, but every path that lowers stock.quantity WITHOUT naming a
-- rack (stock-out / transfer without rack, product-request accept, transfer
-- ship, /stock/adjust, damage report without rack) left the allocations
-- untouched, so sum(rack allocations) could exceed on-hand (found in
-- gandhari_entreprises: 14 product/location pairs). Likewise bin allocations
-- could exceed their rack's allocation when a rack allocation dropped.
--
-- Fix (same transaction as the stock change, via triggers so no code path —
-- SQL function, Node route or ad-hoc SQL — can bypass it):
--   A. stock.quantity decreases   -> release rack allocations so that
--                                    sum(rack_stock at location) <= quantity
--   B. rack_stock.quantity drops  -> release bin allocations so that
--                                    sum(bin_stock in rack) <= rack quantity
--   C. guard: an allocation may never be INCREASED beyond what backs it
--      (SQLSTATE 23514). Decreases always pass.
-- Release order: largest allocation first, then rack/bin code, then id
-- (touches the fewest racks/bins; deterministic).
--
-- Also re-issues restore_damaged_stock so on-hand is credited BEFORE the rack
-- allocation grows (otherwise guard C would reject a legitimate restore).
--
-- Existing drifted rows are NOT repaired here. Guard C only checks increases,
-- so drifted rows block nothing except growing an already-over allocation;
-- any later decrease of an affected stock row releases the excess
-- automatically. For an explicit one-off repair see the NOT-applied
-- manual_repair_rack_drift.sql.
--
-- Idempotent (CREATE OR REPLACE; DROP TRIGGER IF EXISTS + CREATE). New
-- tenants get it via tenantProvisioning.js (FUNCTION_NAMES + triggers).
-- ============================================================================

-- ── A. Release rack allocations when warehouse on-hand drops ────────────────
-- AFTER UPDATE OF quantity ON stock, only when quantity decreased. Covers
-- every path that lowers on-hand without naming a rack — stock_out /
-- transfer_stock without a rack, accept_product_request, ship_transfer,
-- report_damaged_stock without a rack, /stock/adjust, and any direct SQL —
-- inside the same transaction as the change itself.
--
-- RELEASE ORDER (deterministic): largest allocation first, ties broken by
-- rack code, then rack_stock id. Rationale: an un-racked outflow says nothing
-- about where the units physically came from, so we touch as FEW racks as
-- possible (one rack absorbs the whole release whenever it can) and the
-- result is reproducible.
create or replace function template.release_rack_allocations()
returns trigger
language plpgsql
set search_path to 'template', 'public'
as $function$
declare
  v_excess numeric;
  v_take   numeric;
  a        record;
begin
  select coalesce(sum(rs.quantity), 0) - coalesce(new.quantity, 0) into v_excess
  from template.rack_stock rs
  join template.racks r on r.id = rs.rack_id
  where rs.product_id = new.product_id and r.location_id = new.location_id;

  if v_excess <= 0 then
    return null;
  end if;

  for a in
    select rs.id, rs.quantity
    from template.rack_stock rs
    join template.racks r on r.id = rs.rack_id
    where rs.product_id = new.product_id and r.location_id = new.location_id and rs.quantity > 0
    order by rs.quantity desc, r.code asc, rs.id asc
    for update of rs
  loop
    v_take := least(a.quantity, v_excess);
    update template.rack_stock set quantity = quantity - v_take, updated_at = now() where id = a.id;
    v_excess := v_excess - v_take;
    exit when v_excess <= 0;
  end loop;

  return null;
end;
$function$;

-- ── B. Release bin allocations when a rack allocation drops ─────────────────
-- AFTER UPDATE OF quantity ON rack_stock, only when it decreased (stock_out /
-- transfer_stock / report_damaged_stock FROM a rack, PUT /racks/:id/stock
-- lowering an allocation, or the release in A). Same order: largest bin
-- allocation first, ties by bin code, then bin_stock id.
create or replace function template.release_bin_allocations()
returns trigger
language plpgsql
set search_path to 'template', 'public'
as $function$
declare
  v_excess numeric;
  v_take   numeric;
  a        record;
begin
  select coalesce(sum(bs.quantity), 0) - new.quantity into v_excess
  from template.bin_stock bs
  join template.bins b on b.id = bs.bin_id
  where bs.product_id = new.product_id and b.rack_id = new.rack_id;

  if v_excess <= 0 then
    return null;
  end if;

  for a in
    select bs.id, bs.quantity
    from template.bin_stock bs
    join template.bins b on b.id = bs.bin_id
    where bs.product_id = new.product_id and b.rack_id = new.rack_id and bs.quantity > 0
    order by bs.quantity desc, b.code asc, bs.id asc
    for update of bs
  loop
    v_take := least(a.quantity, v_excess);
    update template.bin_stock set quantity = quantity - v_take, updated_at = now() where id = a.id;
    v_excess := v_excess - v_take;
    exit when v_excess <= 0;
  end loop;

  return null;
end;
$function$;

-- ── C. Guard: allocations may never GROW beyond what backs them ─────────────
-- BEFORE INSERT OR UPDATE OF quantity on rack_stock / bin_stock. Decreases
-- always pass (so the A/B releases are never blocked). Increases are rejected
-- (SQLSTATE 23514) when:
--   rack_stock: this product's rack allocations at the location > stock.quantity
--   bin_stock:  this product's bin allocations in the rack     > rack_stock.quantity
-- The row being written is excluded by its natural key and counted as NEW,
-- which is correct for plain updates and for INSERT ... ON CONFLICT upserts.
create or replace function template.guard_allocation_limit()
returns trigger
language plpgsql
set search_path to 'template', 'public'
as $function$
declare
  v_location uuid;
  v_rack     uuid;
  v_others   numeric;
  v_cap      numeric;
begin
  if tg_op = 'UPDATE' and new.quantity <= old.quantity then
    return new;
  end if;

  if tg_table_name = 'rack_stock' then
    select location_id into v_location from template.racks where id = new.rack_id;
    select coalesce(sum(rs.quantity), 0) into v_others
    from template.rack_stock rs join template.racks r on r.id = rs.rack_id
    where rs.product_id = new.product_id and r.location_id = v_location
      and rs.rack_id <> new.rack_id;
    select quantity into v_cap from template.stock
    where product_id = new.product_id and location_id = v_location;
    v_cap := coalesce(v_cap, 0);
    if v_others + new.quantity > v_cap then
      raise exception 'Rack allocations for this product (%) would exceed on-hand stock at this location (%)',
        round(v_others + new.quantity, 3), round(v_cap, 3)
        using errcode = '23514';
    end if;
  else
    select rack_id into v_rack from template.bins where id = new.bin_id;
    select coalesce(sum(bs.quantity), 0) into v_others
    from template.bin_stock bs join template.bins b on b.id = bs.bin_id
    where bs.product_id = new.product_id and b.rack_id = v_rack
      and bs.bin_id <> new.bin_id;
    select quantity into v_cap from template.rack_stock
    where product_id = new.product_id and rack_id = v_rack;
    v_cap := coalesce(v_cap, 0);
    if v_others + new.quantity > v_cap then
      raise exception 'Bin allocations for this product (%) would exceed the rack''s allocation (%)',
        round(v_others + new.quantity, 3), round(v_cap, 3)
        using errcode = '23514';
    end if;
  end if;
  return new;
end;
$function$;


-- ── D. restore_damaged_stock: credit on-hand before growing the rack allocation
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

-- ── E. Triggers (template)
do $alloc_triggers$
declare r record;
begin
  for r in select 'template'::text as s loop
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
