-- ============================================================================
-- 029 — public.tenant_user_index email: backfill + case-insensitive uniqueness
-- ============================================================================
-- Fixes the migrate.sql issues:
--   * `email` was added but never backfilled — rows created before it (22 on
--     the test DB) have email NULL, so those users can't be found at login.
--   * the unique index was case-sensitive (`email`), so 'A@x.com' and
--     'a@x.com' could coexist.
--
-- Public-schema only (tenant_user_index lives in `public`), so there is no
-- template / existing-tenants pair. Per-tenant uniqueness of admin_users.email
-- (case-insensitive) is handled in 027/028 (admin_users_email_lower_key).
--
-- WHY THE INDEX STAYS GLOBAL (not per-tenant): login (routes/auth.js) resolves
-- the tenant from the email alone — `select user_id, schema_name from
-- tenant_user_index where email = $1` and takes the first row. If the same
-- email could exist in two tenants, login would pick an arbitrary tenant. So
-- the email must remain unique across ALL tenants; it is now unique on
-- lower(email).
--
-- Idempotent; never deletes rows. Conflicts are reported, not resolved.
-- ============================================================================

-- 1. Backfill missing emails from each tenant's admin_users (lower-cased).
do $backfill$
declare
  r record;
  v_email text;
  v_filled int := 0;
  v_conflicts int := 0;
  v_missing int := 0;
begin
  for r in
    select t.user_id, t.schema_name
    from public.tenant_user_index t
    join public.companies c on c.schema_name = t.schema_name
    where t.email is null
  loop
    execute format('select lower(btrim(email)) from %I.admin_users where id = $1', r.schema_name)
      into v_email using r.user_id;
    if v_email is null or v_email = '' then
      v_missing := v_missing + 1;
      raise warning 'tenant_user_index user % (%): no admin_users email to backfill from', r.user_id, r.schema_name;
      continue;
    end if;
    if exists (select 1 from public.tenant_user_index where lower(email) = v_email and user_id <> r.user_id) then
      v_conflicts := v_conflicts + 1;
      raise warning 'tenant_user_index user % (%): email % already used by another user — left NULL, resolve manually',
        r.user_id, r.schema_name, v_email;
      continue;
    end if;
    update public.tenant_user_index set email = v_email where user_id = r.user_id;
    v_filled := v_filled + 1;
  end loop;
  raise notice 'tenant_user_index backfill: % filled, % conflicts, % without source email', v_filled, v_conflicts, v_missing;
end;
$backfill$;

-- 2. Normalise stored emails to lower-case (login lower-cases its input), only
--    where that can't collide.
update public.tenant_user_index t
set email = lower(btrim(t.email))
where t.email is not null
  and t.email <> lower(btrim(t.email))
  and not exists (
    select 1 from public.tenant_user_index t2
    where t2.user_id <> t.user_id and lower(t2.email) = lower(btrim(t.email))
  );

-- 3. Case-insensitive global unique index; drop the case-sensitive one only
--    once the replacement exists.
do $idx$
declare v_dupes int;
begin
  select count(*) into v_dupes from (
    select lower(email) from public.tenant_user_index where email is not null group by 1 having count(*) > 1
  ) d;
  if v_dupes > 0 then
    raise warning 'tenant_user_index: % case-insensitive duplicate email group(s) — lower(email) index NOT created; old index kept', v_dupes;
    return;
  end if;
  create unique index if not exists tenant_user_index_email_lower_key on public.tenant_user_index (lower(email));
  drop index if exists public.tenant_user_index_email_idx;
  -- Plain (non-unique) index keeps the existing `where email = $1` lookups fast.
  create index if not exists tenant_user_index_email_plain_idx on public.tenant_user_index (email);
end;
$idx$;
