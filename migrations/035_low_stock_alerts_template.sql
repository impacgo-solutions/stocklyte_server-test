-- ============================================================================
-- 035 — Per-warehouse low-stock alerts (TEMPLATE schema)
-- ============================================================================
-- Pair: run this first, then 036_low_stock_alerts_existing_tenants.sql.
-- Idempotent (IF NOT EXISTS / CREATE OR REPLACE / DROP TRIGGER IF EXISTS).
-- New tenants get it via src/utils/tenantProvisioning.js (TABLES,
-- foreignKeyStatements, FUNCTION_NAMES, triggerStatements).
--
-- Rules (owner-approved):
--   1. Evaluated per (product, location) — one stock row.
--   2. On AVAILABLE = quantity - reserved_quantity, not on-hand.
--   3. Levels: out_of_stock (available <= 0), low_stock (0 < available <=
--      threshold). threshold = products.low_stock_threshold, NULL -> 10, 0 valid.
--   4. Recipients: active tenant admins + active managers AND staff whose
--      location_id is that location. Never viewers, never other warehouses.
--   5. One OPEN alert per (product, location) (stock_alerts, partial unique
--      index). Notify when an alert opens, and again only when it worsens
--      low_stock -> out_of_stock. Replaces the old 24h per-product de-dupe.
--   6. Available back above threshold -> alert resolved (resolved_at). A
--      later drop opens (and notifies) a brand-new alert.
--   7. Notifications carry related_product_id + related_location_id so the
--      app can open "Request stock" / "Transfer" pre-filled.
--
-- Archived (is_active = false) products: state is still tracked but nobody is
-- notified. A low_stock_threshold edit is picked up on the next change of that
-- stock row (the app/reports evaluate the same rule live).
-- ============================================================================

-- ── A. notifications.related_location_id ───────────────────────────────────
alter table template.notifications add column if not exists related_location_id uuid;
do $fk$
begin
  if not exists (select 1 from pg_constraint
                 where conname = 'notifications_related_location_id_fkey'
                   and conrelid = 'template.notifications'::regclass) then
    alter table template.notifications
      add constraint notifications_related_location_id_fkey
      foreign key (related_location_id) references template.locations(id) on delete set null;
  end if;
end;
$fk$;

-- notifications.type gains 'out_of_stock' (the old CHECK only allowed
-- low_stock / transfer / system / product_request, so an out-of-stock alert
-- insert — and with it the stock change that fired it — would fail).
alter table template.notifications drop constraint if exists notifications_type_check;
alter table template.notifications add constraint notifications_type_check
  check (type = any (array['low_stock'::text, 'out_of_stock'::text, 'transfer'::text, 'system'::text, 'product_request'::text]));

-- ── B. Alert state ─────────────────────────────────────────────────────────
create table if not exists template.stock_alerts (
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
  constraint stock_alerts_product_id_fkey foreign key (product_id) references template.products(id) on delete cascade,
  constraint stock_alerts_location_id_fkey foreign key (location_id) references template.locations(id) on delete cascade
);
create unique index if not exists stock_alerts_open_uniq
  on template.stock_alerts (product_id, location_id) where resolved_at is null;
create index if not exists stock_alerts_location_open_idx
  on template.stock_alerts (location_id) where resolved_at is null;
alter table template.stock_alerts enable row level security;

-- ── C. Trigger function ────────────────────────────────────────────────────
create or replace function template.notify_low_stock()
returns trigger
language plpgsql
security definer
set search_path to 'template', 'public'
as $function$
declare
  v_threshold     numeric;
  v_product_name  text;
  v_active        boolean;
  v_location_name text;
  v_available     numeric;
  v_level         text;
  v_open          template.stock_alerts%rowtype;
  v_title         text;
  v_body          text;
begin
  select coalesce(p.low_stock_threshold, 10), p.name, p.is_active
    into v_threshold, v_product_name, v_active
  from template.products p where p.id = new.product_id;
  if not found then
    return new;
  end if;

  v_available := coalesce(new.quantity, 0) - coalesce(new.reserved_quantity, 0);
  v_level := case
               when v_available <= 0 then 'out_of_stock'
               when v_available <= v_threshold then 'low_stock'
             end;

  -- The stock row itself is locked by the UPDATE/INSERT that fired us, so two
  -- changes to the same (product, location) are already serialized here.
  select * into v_open
  from template.stock_alerts a
  where a.product_id = new.product_id and a.location_id = new.location_id and a.resolved_at is null
  for update;

  if v_level is null then
    if v_open.id is not null then
      update template.stock_alerts
        set resolved_at = now(), available = v_available, threshold = v_threshold
        where id = v_open.id;
    end if;
    return new;
  end if;

  if v_open.id is null then
    insert into template.stock_alerts (product_id, location_id, level, available, threshold, last_notified_at)
    values (new.product_id, new.location_id, v_level, v_available, v_threshold, now())
    on conflict (product_id, location_id) where resolved_at is null do nothing;
    if not found then
      return new;
    end if;
  elsif v_open.level = 'low_stock' and v_level = 'out_of_stock' then
    update template.stock_alerts
      set level = v_level, level_changed_at = now(), last_notified_at = now(),
          available = v_available, threshold = v_threshold
      where id = v_open.id;
  else
    -- Still open at the same level, or improved out -> low: no notification.
    if v_open.level <> v_level or v_open.available <> v_available or v_open.threshold <> v_threshold then
      update template.stock_alerts
        set level = v_level,
            level_changed_at = case when v_open.level <> v_level then now() else level_changed_at end,
            available = v_available, threshold = v_threshold
        where id = v_open.id;
    end if;
    return new;
  end if;

  if not coalesce(v_active, false) then
    return new;
  end if;

  select name into v_location_name from template.locations where id = new.location_id;
  if v_level = 'out_of_stock' then
    v_title := 'Out of Stock Alert';
    v_body  := v_product_name || ' is out of stock at ' || coalesce(v_location_name, 'a warehouse')
               || ' (' || trim_scale(round(v_available, 3)) || ' available)';
  else
    v_title := 'Low Stock Alert';
    v_body  := v_product_name || ' is running low at ' || coalesce(v_location_name, 'a warehouse')
               || ' (' || trim_scale(round(v_available, 3)) || ' available, threshold '
               || trim_scale(v_threshold) || ')';
  end if;

  insert into template.notifications (user_id, title, body, type, related_product_id, related_location_id)
  select u.id, v_title, v_body, v_level, new.product_id, new.location_id
  from template.admin_users u
  where u.is_active
    and (u.role = 'admin'
         or (u.role in ('manager', 'staff') and u.location_id = new.location_id));

  return new;
end;
$function$;

-- ── D. Trigger: also fires on reserved_quantity changes ────────────────────
drop trigger if exists stock_low_stock_check on template.stock;
create trigger stock_low_stock_check
  after insert or update of quantity, reserved_quantity on template.stock
  for each row execute function template.notify_low_stock();

-- ── E. Backfill (silent: state only, no notifications) ─────────────────────
insert into template.stock_alerts (product_id, location_id, level, available, threshold)
select s.product_id, s.location_id,
       case when s.quantity - s.reserved_quantity <= 0 then 'out_of_stock' else 'low_stock' end,
       s.quantity - s.reserved_quantity, coalesce(p.low_stock_threshold, 10)
from template.stock s join template.products p on p.id = s.product_id
where s.quantity - s.reserved_quantity <= coalesce(p.low_stock_threshold, 10)
on conflict (product_id, location_id) where resolved_at is null do nothing;
