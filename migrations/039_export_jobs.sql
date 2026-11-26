-- ============================================================================
-- 039 — Background report exports (REPORTS.txt)
-- ============================================================================
-- 1. public.export_jobs — one row per export request: job metadata AND the work
--    queue (workers claim rows with FOR UPDATE SKIP LOCKED; LISTEN/NOTIFY on
--    channel 'export_jobs' wakes them). File CONTENTS are never stored here —
--    only a storage reference (path) to the generated file.
-- 2. Every tenant + template: notifications may have type 'export' and carry
--    related_export_id (the job the in-app notification links to).
--
-- Additive and idempotent: create ... if not exists / add column if not
-- exists; the notifications CHECK constraint is re-created with one extra
-- allowed value (all existing values kept). No data is modified.
-- ============================================================================

create table if not exists public.export_jobs (
  id                 uuid primary key default gen_random_uuid(),   -- unguessable job id
  tenant_schema      text not null references public.companies (schema_name) on delete cascade,
  requested_by       uuid not null,                                -- verified JWT subject
  requester_role     text not null,
  scope_location_id  uuid,                                         -- warehouse restriction at request time
  module             text not null,
  report_type        text not null,
  format             text not null check (format in ('csv', 'xlsx')),
  filters            jsonb not null default '{}'::jsonb,
  dedupe_key         text not null,
  status             text not null default 'queued'
                     check (status in ('queued', 'processing', 'completed', 'failed', 'cancelled', 'expired')),
  progress           integer not null default 0 check (progress between 0 and 100),
  total_records      bigint,
  processed_records  bigint not null default 0,
  file_name          text,
  file_size          bigint,
  file_sha256        text,
  storage_ref        text,                                         -- relative path inside the export store
  error              text,
  attempts           integer not null default 0,
  max_attempts       integer not null default 3,
  run_after          timestamptz not null default now(),
  locked_by          text,
  heartbeat_at       timestamptz,
  created_at         timestamptz not null default now(),
  started_at         timestamptz,
  completed_at       timestamptz,
  expires_at         timestamptz,
  notified_at        timestamptz
);

-- Worker claim: oldest runnable queued job first.
create index if not exists export_jobs_queue_idx
  on public.export_jobs (run_after, created_at) where status = 'queued';
-- History pages (cursor: created_at desc, id desc) per tenant / per user.
create index if not exists export_jobs_tenant_created_idx
  on public.export_jobs (tenant_schema, created_at desc, id desc);
create index if not exists export_jobs_user_created_idx
  on public.export_jobs (tenant_schema, requested_by, created_at desc, id desc);
-- Reaper / expiry sweeps.
create index if not exists export_jobs_processing_idx
  on public.export_jobs (heartbeat_at) where status = 'processing';
create index if not exists export_jobs_expiry_idx
  on public.export_jobs (expires_at) where status = 'completed';
-- Duplicate control: one ACTIVE job per user + identical request.
create unique index if not exists export_jobs_active_dedupe_key
  on public.export_jobs (tenant_schema, requested_by, dedupe_key) where status in ('queued', 'processing');

-- RLS on (no policies): only the owning backend role can read it, like the
-- tenant tables (see migrations/034).
alter table public.export_jobs enable row level security;

-- ── notifications: type 'export' + related_export_id ───────────────────────
do $$
declare
  s record;
begin
  for s in
    select 'template'::text as n where exists (select 1 from pg_namespace where nspname = 'template')
    union
    select c.schema_name from public.companies c join pg_namespace ns on ns.nspname = c.schema_name
    order by 1
  loop
    if to_regclass(format('%I.notifications', s.n)) is null then continue; end if;
    execute format('alter table %I.notifications add column if not exists related_export_id uuid', s.n);
    execute format('alter table %I.notifications drop constraint if exists notifications_type_check', s.n);
    execute format($c$alter table %I.notifications add constraint notifications_type_check
      check (type = any (array['low_stock', 'out_of_stock', 'transfer', 'system', 'product_request', 'export']))$c$, s.n);
    raise notice '039: notifications updated on %', s.n;
  end loop;
end
$$;

-- Verify:
--   select count(*) from public.export_jobs;                       -- table exists
--   select pg_get_constraintdef(oid) from pg_constraint
--   where conname = 'notifications_type_check' and connamespace = 'template'::regnamespace;
