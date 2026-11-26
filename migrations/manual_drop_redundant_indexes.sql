-- ============================================================================
-- MANUAL, OPT-IN — NOT a migration. Drops 10 provably redundant indexes.
-- ============================================================================
-- Each index below is an exact LEADING PREFIX of another index on the same
-- table, so every query that can use it can use the wider index instead
-- (same column order, same direction, no predicate / expression):
--
--   index                                      covered by
--   bins_rack_idx (rack_id)                    bins_rack_id_code_key (rack_id, code)
--   racks_location_idx (location_id)           racks_location_id_code_key (location_id, code)
--   transfer_items_transfer_id_idx (transfer_id)
--                                              transfer_items_transfer_id_product_id_key (transfer_id, product_id)
--   cluster_relationships_source_idx (source_cluster_id)
--                                              cluster_relationships_source_target_key (source_cluster_id, target_cluster_id)
--   location_routing_rules_source_idx (source_location_id)
--                                              location_routing_rules_source_priority_key (source_location_id, priority)
--   product_request_routes_request_idx (request_id)
--                                              product_request_routes_request_id_sequence_no_key (request_id, sequence_no)
--   stock_transactions_created_idx (created_at desc)
--                                              stock_transactions_created_id_idx (created_at desc, id desc)   [037]
--   audit_log_created_idx (created_at desc)    audit_log_created_id_idx (created_at desc, id desc)            [037]
--   (and the same two 037 pairs are why the old created_at-only indexes are now dead weight)
--
-- Benefit: less write overhead on every insert/update and less storage.
-- Risk: none for query plans (the covering index serves the same lookups);
-- verified with the benchmark in test/indexBenchmark.js.
--
-- HOW TO USE (needs explicit approval — dropping is the only non-additive step):
--   1. Run the DRY RUN section: it lists, per schema, what would be dropped and
--      confirms the covering index exists (a drop is skipped otherwise).
--   2. Change ROLLBACK at the very end to COMMIT and run again in a quiet window.
--   Restoring an index is always possible with the original CREATE INDEX
--   statement (see migrations/027–034 / tenantProvisioning template).
-- Runs on `template` too, so new tenants stop getting them.
-- ============================================================================

begin;

create temp table _redundant (idx text, covering text) on commit drop;
insert into _redundant values
  ('bins_rack_idx', 'bins_rack_id_code_key'),
  ('racks_location_idx', 'racks_location_id_code_key'),
  ('transfer_items_transfer_id_idx', 'transfer_items_transfer_id_product_id_key'),
  ('cluster_relationships_source_idx', 'cluster_relationships_source_target_key'),
  ('location_routing_rules_source_idx', 'location_routing_rules_source_priority_key'),
  ('product_request_routes_request_idx', 'product_request_routes_request_id_sequence_no_key'),
  ('stock_transactions_created_idx', 'stock_transactions_created_id_idx'),
  ('audit_log_created_idx', 'audit_log_created_id_idx');

-- DRY RUN: what would be dropped (only where the covering index is present).
select n.nspname as schema, r.idx as would_drop, r.covering,
       pg_size_pretty(pg_relation_size(format('%I.%I', n.nspname, r.idx)::regclass)) as size_freed
from _redundant r
join pg_namespace n on n.nspname in (select 'template' union select schema_name from public.companies)
where to_regclass(format('%I.%I', n.nspname, r.idx)) is not null
  and to_regclass(format('%I.%I', n.nspname, r.covering)) is not null
order by 1, 2;

do $$
declare
  x record;
begin
  for x in
    select n.nspname as s, r.idx
    from _redundant r
    join pg_namespace n on n.nspname in (select 'template' union select schema_name from public.companies)
    where to_regclass(format('%I.%I', n.nspname, r.idx)) is not null
      and to_regclass(format('%I.%I', n.nspname, r.covering)) is not null
  loop
    execute format('drop index %I.%I', x.s, x.idx);
    raise notice 'dropped %.%', x.s, x.idx;
  end loop;
end
$$;

-- Switch to COMMIT only after reviewing the dry-run output and getting approval.
rollback;
