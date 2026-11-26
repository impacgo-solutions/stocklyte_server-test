-- ============================================================================
-- 040 (PROPOSED — NOT APPLIED to TEST or PRODUCTION; requires approval)
-- Declarative RANGE partitioning of <tenant>.stock_transactions on created_at
-- ============================================================================
-- See docs/PARTITIONING.md for the audit, the benchmarks and WHEN to use this.
-- Verified end-to-end only on a local throwaway database.
--
-- This file only CREATES FUNCTIONS (in public). Nothing is converted until a
-- function is explicitly called for a schema:
--
--   select public.stocklyte_partition_stock_transactions('impacgo_demo', 'year');   -- convert (one tx)
--   select public.stocklyte_ensure_tx_partitions('impacgo_demo');                   -- maintenance (idempotent)
--   select * from public.stocklyte_tx_partition_report();                            -- monitoring
--   select public.stocklyte_unpartition_stock_transactions('impacgo_demo');          -- rollback
--
-- Design (why it is safe for StockLyte):
--  * Nothing references stock_transactions by foreign key, so the primary key
--    can become (id, created_at). id stays a random UUID (gen_random_uuid()),
--    so it remains globally unique in practice; lookups by id use the PK on
--    every partition (leading column id).
--  * The app and every DB function insert with created_at = now() (default);
--    no UPDATE/DELETE exists. Rows therefore always land in the current
--    partition; future partitions are pre-created. A DEFAULT partition is kept
--    as a safety net and monitored (it must stay empty).
--  * Conversion copies rows into a new partitioned table inside ONE
--    transaction holding an ACCESS EXCLUSIVE lock on the old table (writes to
--    this tenant's transactions wait for the copy: ~3 s per 10 lakh rows
--    measured locally). Row count, total quantity and per-type totals are
--    verified before commit; any mismatch aborts and rolls everything back.
--  * The old table is KEPT as stock_transactions_legacy (never dropped here)
--    so rollback is a rename. Rollback first copies rows written after the
--    conversion back into the legacy table — no transaction is lost.
--  * Index names, FKs, check constraints, defaults, RLS flags and ownership
--    are carried over, so tooling that matches template index names keeps
--    working.
-- ============================================================================

-- Partition name for the period containing ts, by interval.
create or replace function public.stocklyte_tx_partition_name(p_interval text, p_start timestamptz)
returns text language sql immutable as $$
  select 'stock_transactions_' || case p_interval
    when 'month'   then to_char(p_start at time zone 'UTC', 'YYYY_MM')
    when 'quarter' then to_char(p_start at time zone 'UTC', 'YYYY"q"Q')
    when 'year'    then to_char(p_start at time zone 'UTC', 'YYYY')
  end
$$;

-- Period start (UTC) for ts.
create or replace function public.stocklyte_tx_period_start(p_interval text, p_ts timestamptz)
returns timestamptz language sql immutable as $$
  select (date_trunc(p_interval, p_ts at time zone 'UTC')) at time zone 'UTC'
$$;

-- Interval used by an already-partitioned table, read from its partition names.
create or replace function public.stocklyte_tx_interval(p_schema text)
returns text language sql stable as $$
  select case
    when bool_or(c.relname ~ '^stock_transactions_\d{4}_\d{2}$') then 'month'
    when bool_or(c.relname ~ '^stock_transactions_\d{4}q\d$')     then 'quarter'
    when bool_or(c.relname ~ '^stock_transactions_\d{4}$')        then 'year'
  end
  from pg_inherits i
  join pg_class c on c.oid = i.inhrelid
  where i.inhparent = to_regclass(format('%I.stock_transactions', p_schema))
$$;

-- ── Maintenance: create missing partitions from the current period up to
--    p_ahead periods ahead. Idempotent; safe to run any time (daily cron).
--    Returns the number of partitions created. Never moves or deletes data. ──
create or replace function public.stocklyte_ensure_tx_partitions(p_schema text, p_ahead int default 3)
returns int language plpgsql as $$
declare
  v_parent regclass := to_regclass(format('%I.stock_transactions', p_schema));
  v_interval text;
  v_step interval;
  v_start timestamptz;
  v_name text;
  v_created int := 0;
  v_owner text;
  v_rls boolean; v_force boolean;
begin
  if v_parent is null or (select relkind from pg_class where oid = v_parent) <> 'p' then
    return 0; -- not partitioned: nothing to do
  end if;
  v_interval := coalesce(public.stocklyte_tx_interval(p_schema), 'month');
  v_step := ('1 ' || v_interval)::interval;
  select pg_get_userbyid(relowner), relrowsecurity, relforcerowsecurity into v_owner, v_rls, v_force
    from pg_class where oid = v_parent;
  for i in 0 .. greatest(p_ahead, 0) loop
    v_start := public.stocklyte_tx_period_start(v_interval, now()) + v_step * i;
    v_name := public.stocklyte_tx_partition_name(v_interval, v_start);
    if to_regclass(format('%I.%I', p_schema, v_name)) is null then
      -- If the DEFAULT partition already holds rows of this period, PostgreSQL
      -- refuses the attach; surface it instead of moving data silently.
      begin
        execute format('create table %I.%I partition of %I.stock_transactions for values from (%L) to (%L)',
                       p_schema, v_name, p_schema, v_start, v_start + v_step);
      exception when check_violation then
        raise warning 'stocklyte: %.% not created — DEFAULT partition holds rows for this period; run stocklyte_move_default_rows(%L)',
          p_schema, v_name, p_schema;
        continue;
      end;
      execute format('alter table %I.%I owner to %I', p_schema, v_name, v_owner);
      if v_rls then execute format('alter table %I.%I enable row level security', p_schema, v_name); end if;
      if v_force then execute format('alter table %I.%I force row level security', p_schema, v_name); end if;
      v_created := v_created + 1;
    end if;
  end loop;
  return v_created;
end
$$;

-- ── Controlled repair: move rows that fell into the DEFAULT partition into
--    proper partitions (creating them). Same rows, same ids; one transaction. ──
create or replace function public.stocklyte_move_default_rows(p_schema text)
returns int language plpgsql as $$
declare
  v_interval text := coalesce(public.stocklyte_tx_interval(p_schema), 'month');
  v_step interval := ('1 ' || v_interval)::interval;
  v_def text := format('%I.stock_transactions_default', p_schema);
  v_moved int := 0;
  r record;
begin
  if to_regclass(v_def) is null then return 0; end if;
  execute format('create temp table _st_moving on commit drop as select * from %s with no data', v_def);
  execute format('insert into _st_moving select * from %s', v_def);
  execute format('delete from %s', v_def);
  for r in select distinct public.stocklyte_tx_period_start(v_interval, created_at) s from _st_moving loop
    if to_regclass(format('%I.%I', p_schema, public.stocklyte_tx_partition_name(v_interval, r.s))) is null then
      execute format('create table %I.%I partition of %I.stock_transactions for values from (%L) to (%L)',
                     p_schema, public.stocklyte_tx_partition_name(v_interval, r.s), p_schema, r.s, r.s + v_step);
    end if;
  end loop;
  execute format('insert into %I.stock_transactions select * from _st_moving', p_schema);
  get diagnostics v_moved = row_count;
  return v_moved;
end
$$;

-- ── Conversion (one transaction; call inside BEGIN … COMMIT). ─────────────
create or replace function public.stocklyte_partition_stock_transactions(
  p_schema text, p_interval text default 'year', p_ahead int default 2)
returns jsonb language plpgsql as $$
declare
  v_old regclass := to_regclass(format('%I.stock_transactions', p_schema));
  v_owner text; v_rls boolean; v_force boolean; v_acl aclitem[];
  v_idx text[]; v_fks text[]; v_def text;
  v_min timestamptz; v_step interval; v_start timestamptz; v_parts int := 0;
  r record;
  a_cnt bigint; a_sum numeric; a_types jsonb;
  b_cnt bigint; b_sum numeric; b_types jsonb;
  t0 timestamptz := clock_timestamp();
begin
  if p_interval not in ('month', 'quarter', 'year') then
    raise exception 'interval must be month, quarter or year';
  end if;
  if v_old is null then raise exception '%.stock_transactions does not exist', p_schema; end if;
  if (select relkind from pg_class where oid = v_old) = 'p' then
    raise notice '%.stock_transactions is already partitioned', p_schema;
    return jsonb_build_object('schema', p_schema, 'status', 'already_partitioned');
  end if;
  if to_regclass(format('%I.stock_transactions_legacy', p_schema)) is not null then
    raise exception '%.stock_transactions_legacy already exists — resolve the previous conversion first', p_schema;
  end if;
  if exists (select 1 from pg_constraint where confrelid = v_old) then
    raise exception 'a foreign key references %.stock_transactions — conversion not supported', p_schema;
  end if;

  -- Writers wait (they queue, they are not rejected) until commit.
  execute format('lock table %s in access exclusive mode', v_old);

  select pg_get_userbyid(relowner), relrowsecurity, relforcerowsecurity, relacl
    into v_owner, v_rls, v_force, v_acl from pg_class where oid = v_old;
  -- Secondary indexes / FKs exactly as they are today (definitions still name
  -- the original table, so they re-target the new parent verbatim).
  select array_agg(pg_get_indexdef(i.indexrelid) order by c.relname) into v_idx
    from pg_index i join pg_class c on c.oid = i.indexrelid
   where i.indrelid = v_old and not i.indisprimary;
  select array_agg(format('alter table %I.stock_transactions add constraint %I %s', p_schema, conname, pg_get_constraintdef(oid)) order by conname)
    into v_fks from pg_constraint where conrelid = v_old and contype = 'f';

  execute format('select count(*), coalesce(sum(quantity),0), min(created_at) from %s', v_old) into a_cnt, a_sum, v_min;
  execute format('select coalesce(jsonb_object_agg(transaction_type, s), ''{}'') from (select transaction_type, sum(quantity) s from %s group by 1) x', v_old) into a_types;

  -- Old table → *_legacy (indexes renamed too, so names are free for the new parent).
  execute format('alter table %s rename to stock_transactions_legacy', v_old);
  for r in select c.relname from pg_index i join pg_class c on c.oid = i.indexrelid where i.indrelid = v_old loop
    execute format('alter index %I.%I rename to %I', p_schema, r.relname, left(r.relname, 56) || '_legacy');
  end loop;

  execute format($s$create table %1$I.stock_transactions
      (like %1$I.stock_transactions_legacy including defaults including constraints including comments including storage including statistics)
      partition by range (created_at)$s$, p_schema);
  execute format('alter table %I.stock_transactions add constraint stock_transactions_pkey primary key (id, created_at)', p_schema);

  v_step := ('1 ' || p_interval)::interval;
  v_start := public.stocklyte_tx_period_start(p_interval, coalesce(v_min, now()));
  while v_start <= public.stocklyte_tx_period_start(p_interval, now()) + v_step * p_ahead loop
    execute format('create table %I.%I partition of %I.stock_transactions for values from (%L) to (%L)',
                   p_schema, public.stocklyte_tx_partition_name(p_interval, v_start), p_schema, v_start, v_start + v_step);
    v_parts := v_parts + 1;
    v_start := v_start + v_step;
  end loop;
  execute format('create table %1$I.stock_transactions_default partition of %1$I.stock_transactions default', p_schema);

  execute format('insert into %1$I.stock_transactions select * from %1$I.stock_transactions_legacy', p_schema);

  -- Indexes after the load (faster), on the parent → every partition.
  foreach v_def in array coalesce(v_idx, '{}') loop execute v_def; end loop;
  foreach v_def in array coalesce(v_fks, '{}') loop execute v_def; end loop;

  -- Ownership, RLS, grants.
  for r in select c.oid::regclass rel from pg_class c
            where c.oid = to_regclass(format('%I.stock_transactions', p_schema))
               or c.oid in (select inhrelid from pg_inherits where inhparent = to_regclass(format('%I.stock_transactions', p_schema))) loop
    execute format('alter table %s owner to %I', r.rel, v_owner);
    if v_rls then execute format('alter table %s enable row level security', r.rel); end if;
    if v_force then execute format('alter table %s force row level security', r.rel); end if;
  end loop;
  if v_acl is not null then
    for r in select (aclexplode(v_acl)).* loop
      if r.grantee <> 0 and pg_get_userbyid(r.grantee) <> v_owner then
        execute format('grant %s on %I.stock_transactions to %I', r.privilege_type, p_schema, pg_get_userbyid(r.grantee));
      end if;
    end loop;
  end if;

  -- Verify: identical rows and totals, nothing in DEFAULT.
  execute format('select count(*), coalesce(sum(quantity),0) from %I.stock_transactions', p_schema) into b_cnt, b_sum;
  execute format('select coalesce(jsonb_object_agg(transaction_type, s), ''{}'') from (select transaction_type, sum(quantity) s from %I.stock_transactions group by 1) x', p_schema) into b_types;
  if a_cnt <> b_cnt or a_sum <> b_sum or a_types <> b_types then
    raise exception 'verification failed for %: rows %/% qty %/% types %/%', p_schema, a_cnt, b_cnt, a_sum, b_sum, a_types, b_types;
  end if;
  execute format('select count(*) from %I.stock_transactions_default', p_schema) into b_cnt;
  if b_cnt <> 0 then raise exception 'verification failed for %: % rows in DEFAULT partition', p_schema, b_cnt; end if;

  execute format('analyze %I.stock_transactions', p_schema);
  return jsonb_build_object('schema', p_schema, 'status', 'converted', 'interval', p_interval,
                            'rows', a_cnt, 'quantity', a_sum, 'partitions', v_parts + 1,
                            'indexes', coalesce(array_length(v_idx, 1), 0) + 1, 'foreign_keys', coalesce(array_length(v_fks, 1), 0),
                            'ms', round(extract(epoch from clock_timestamp() - t0) * 1000));
end
$$;

-- ── Rollback (one transaction). Rows written after the conversion are copied
--    into the legacy table first; then the names are swapped back. The
--    partitioned table is kept as stock_transactions_partitioned_rb. ────────
create or replace function public.stocklyte_unpartition_stock_transactions(p_schema text)
returns jsonb language plpgsql as $$
declare
  v_new regclass := to_regclass(format('%I.stock_transactions', p_schema));
  v_legacy regclass := to_regclass(format('%I.stock_transactions_legacy', p_schema));
  v_added bigint; a bigint; b bigint;
  r record;
begin
  if v_new is null or (select relkind from pg_class where oid = v_new) <> 'p' then
    raise exception '%.stock_transactions is not partitioned', p_schema;
  end if;
  if v_legacy is null then raise exception '%.stock_transactions_legacy not found — cannot roll back', p_schema; end if;
  execute format('lock table %s, %s in access exclusive mode', v_new, v_legacy);
  execute format('insert into %s select n.* from %s n where not exists (select 1 from %s o where o.id = n.id)', v_legacy, v_new, v_legacy);
  get diagnostics v_added = row_count;
  execute format('select count(*) from %s', v_new) into a;
  execute format('select count(*) from %s', v_legacy) into b;
  if a <> b then raise exception 'rollback verification failed: partitioned % rows, legacy % rows', a, b; end if;
  execute format('alter table %s rename to stock_transactions_partitioned_rb', v_new);
  for r in select c.relname from pg_index i join pg_class c on c.oid = i.indexrelid where i.indrelid = v_new loop
    execute format('alter index %I.%I rename to %I', p_schema, r.relname, left(r.relname, 59) || '_rb');
  end loop;
  execute format('alter table %s rename to stock_transactions', v_legacy);
  for r in select c.relname from pg_index i join pg_class c on c.oid = i.indexrelid where i.indrelid = v_legacy and c.relname like '%\_legacy' loop
    execute format('alter index %I.%I rename to %I', p_schema, r.relname, regexp_replace(r.relname, '_legacy$', ''));
  end loop;
  return jsonb_build_object('schema', p_schema, 'status', 'rolled_back', 'rows', b, 'rows_copied_back', v_added);
end
$$;

-- ── Monitoring: one row per tenant partitioned table. ──────────────────────
create or replace function public.stocklyte_tx_partition_report()
returns table (schema_name text, partition_interval text, partitions int, total_size text,
               default_rows bigint, future_partitions int, newest_partition text, oldest_partition text)
language plpgsql stable as $$
declare s record;
begin
  for s in select c.schema_name from public.companies c
           union select 'template' order by 1 loop
    if to_regclass(format('%I.stock_transactions', s.schema_name)) is null
       or (select relkind from pg_class where oid = to_regclass(format('%I.stock_transactions', s.schema_name))) <> 'p' then
      continue;
    end if;
    schema_name := s.schema_name;
    partition_interval := public.stocklyte_tx_interval(s.schema_name);
    select count(*)::int, pg_size_pretty(sum(pg_total_relation_size(i.inhrelid))),
           count(*) filter (where c.relname <> 'stock_transactions_default'
                            and c.relname > public.stocklyte_tx_partition_name(partition_interval, now()))::int,
           max(c.relname) filter (where c.relname <> 'stock_transactions_default'),
           min(c.relname) filter (where c.relname <> 'stock_transactions_default')
      into partitions, total_size, future_partitions, newest_partition, oldest_partition
      from pg_inherits i join pg_class c on c.oid = i.inhrelid
     where i.inhparent = to_regclass(format('%I.stock_transactions', s.schema_name));
    if to_regclass(format('%I.stock_transactions_default', s.schema_name)) is not null then
      execute format('select count(*) from %I.stock_transactions_default', s.schema_name) into default_rows;
    else
      default_rows := null;
    end if;
    return next;
  end loop;
end
$$;
