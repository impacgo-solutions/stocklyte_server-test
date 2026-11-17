-- 034 — Bring every existing tenant's index / unique-constraint NAMES and row-level-
-- security flags in line with the `template` schema (follow-up to 033).
-- Idempotent; never drops or creates an index, never touches data.
--
-- Why: `create table ... (like template.x including all)` (tenantProvisioning.js before
-- 2026-11-17) and the hand-written DDL in 001/002 gave tenants auto-generated or older
-- names for otherwise identical indexes (e.g. stock_transactions_created_at_idx vs the
-- template's stock_transactions_created_idx; product_request_routes_request_seq_key vs
-- product_request_routes_request_id_sequence_no_key). Later migrations address these by
-- the template name (`create index if not exists <name>`, `drop constraint if exists
-- <name>`), which on a drifted tenant silently creates a duplicate index or drops nothing.
--
-- Matching rule (same as tenantProvisioning.alignIndexNamesWithTemplate): same table,
-- same uniqueness, identical definition after " USING ". A constraint-backed index is
-- renamed with ALTER TABLE ... RENAME CONSTRAINT (which renames the index too).
-- Each rename goes through a temporary name, so swaps never collide; if the template
-- name is already used by a DIFFERENT (non-matching) object in that schema, the index is
-- put back to its original name and a WARNING is raised instead.
--
-- RLS: the template has ROW LEVEL SECURITY enabled (no policies) on 11 tables; LIKE never
-- copied that flag, so no tenant had it. Enabled here to match. Safe for the backend:
-- every tenant table is owned by the backend's own role (verified 2026-11-17 on TEST:
-- all owned by the connecting role), and RLS without FORCE never applies to the owner.
-- It only denies non-owner roles (e.g. Supabase anon/authenticated) — defence in depth.
-- If your production backend connects as a NON-owner role without BYPASSRLS, do NOT run
-- part 2 (it would hide every row from the API).

do $$
declare
  s record;
  t record;
  r record;
  v_i int;
  v_n_renamed int;
  v_conflict boolean;
begin
  for s in select c.schema_name from public.companies c
           join pg_namespace n on n.nspname = c.schema_name order by 1 loop
    v_n_renamed := 0;

    create temp table if not exists _m034 (
      tablename text, oldname text, tmpname text, target text, is_constraint boolean
    ) on commit drop;
    truncate _m034;

    -- Pair each tenant index with the template index of identical definition but a
    -- different name. row_number() pairs duplicates one-to-one deterministically.
    insert into _m034 (tablename, oldname, target, is_constraint)
    with tmpl as (
      select i.tablename, i.indexname,
             i.indexdef ~* '^create unique index' as is_unique,
             substring(i.indexdef from ' USING .*$') as body
      from pg_indexes i where i.schemaname = 'template'
    ), mine as (
      select i.tablename, i.indexname,
             i.indexdef ~* '^create unique index' as is_unique,
             substring(i.indexdef from ' USING .*$') as body,
             exists (select 1 from pg_constraint co
                     where co.conindid = format('%I.%I', i.schemaname, i.indexname)::regclass) as is_constraint
      from pg_indexes i where i.schemaname = s.schema_name
    ), tmpl_free as (       -- template names not already present (by name) with that def
      select tx.*, row_number() over (partition by tx.tablename, tx.is_unique, tx.body order by tx.indexname) rn
      from tmpl tx
      where not exists (select 1 from mine m where m.tablename = tx.tablename and m.indexname = tx.indexname
                          and m.is_unique = tx.is_unique and m.body = tx.body)
    ), mine_free as (       -- tenant indexes whose name/def pair is not in template
      select m.*, row_number() over (partition by m.tablename, m.is_unique, m.body order by m.indexname) rn
      from mine m
      where not exists (select 1 from tmpl tx where tx.tablename = m.tablename and tx.indexname = m.indexname
                          and tx.is_unique = m.is_unique and tx.body = m.body)
    )
    select mf.tablename, mf.indexname, tf.indexname, mf.is_constraint
    from mine_free mf join tmpl_free tf
      on tf.tablename = mf.tablename and tf.is_unique = mf.is_unique and tf.body = mf.body and tf.rn = mf.rn;

    -- pass 1: move to temporary names
    v_i := 0;
    for r in select * from _m034 order by tablename, oldname loop
      v_i := v_i + 1;
      update _m034 set tmpname = '__m034_tmp_' || v_i where oldname = r.oldname and tablename = r.tablename;
      if r.is_constraint then
        execute format('alter table %I.%I rename constraint %I to %I', s.schema_name, r.tablename, r.oldname, '__m034_tmp_' || v_i);
      else
        execute format('alter index %I.%I rename to %I', s.schema_name, r.oldname, '__m034_tmp_' || v_i);
      end if;
    end loop;

    -- pass 2: final names (or back to the original on a genuine name clash)
    for r in select * from _m034 order by tablename, oldname loop
      v_conflict := exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
                            where n.nspname = s.schema_name and c.relname = r.target)
                 or exists (select 1 from pg_constraint co join pg_namespace n on n.oid = co.connamespace
                            where n.nspname = s.schema_name and co.conname = r.target);
      if r.is_constraint then
        execute format('alter table %I.%I rename constraint %I to %I', s.schema_name, r.tablename, r.tmpname,
                       case when v_conflict then r.oldname else r.target end);
      else
        execute format('alter index %I.%I rename to %I', s.schema_name, r.tmpname,
                       case when v_conflict then r.oldname else r.target end);
      end if;
      if v_conflict then
        raise warning '%: % on % NOT renamed to % — that name is already used by another object',
          s.schema_name, r.oldname, r.tablename, r.target;
      else
        v_n_renamed := v_n_renamed + 1;
      end if;
    end loop;

    if v_n_renamed > 0 then
      raise notice '%: renamed % index/constraint name(s) to match template', s.schema_name, v_n_renamed;
    end if;

    -- 2. RLS flags
    for t in select c.relname, c.relrowsecurity, c.relforcerowsecurity
             from pg_class c join pg_namespace n on n.oid = c.relnamespace
             where n.nspname = 'template' and c.relkind = 'r' and (c.relrowsecurity or c.relforcerowsecurity) loop
      if exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
                 where n.nspname = s.schema_name and c.relname = t.relname and c.relkind = 'r'
                   and (c.relrowsecurity is distinct from t.relrowsecurity
                        or c.relforcerowsecurity is distinct from t.relforcerowsecurity)) then
        if t.relrowsecurity then
          execute format('alter table %I.%I enable row level security', s.schema_name, t.relname);
        end if;
        if t.relforcerowsecurity then
          execute format('alter table %I.%I force row level security', s.schema_name, t.relname);
        end if;
      end if;
    end loop;
  end loop;
end $$;
