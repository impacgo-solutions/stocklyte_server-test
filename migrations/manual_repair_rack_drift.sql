-- ============================================================================
-- MANUAL, ONE-OFF repair: rack/bin allocations exceeding the stock behind them
-- ============================================================================
-- NOT a migration — do NOT add to an automated run. Review the dry run first.
--
-- Background: before migrations 031/032, lowering stock.quantity without
-- naming a rack (stock-out/transfer without rack, request accept, transfer
-- ship, /stock/adjust, damage without rack) never touched rack_stock, so the
-- rack breakdown could exceed on-hand. On the test DB this affects 14
-- product/location pairs in gandhari_entreprises (e.g. WM-100 @ Benguluru:
-- racks 20 vs on-hand 2). 031/032 prevent new drift and release excess
-- automatically on the NEXT decrease of an affected stock row; this script
-- fixes the existing rows immediately.
--
-- Repair rule = same as the 031 trigger: release the excess from the LARGEST
-- allocation first (ties: rack code, then id); the rack_stock decrease then
-- fires release_bin_allocations, which trims bins in the same way. Nothing is
-- deleted; rows reduced to 0 are kept.
--
-- HOW TO USE
--   1. Set the schema in BOTH sections (search for  v_schema / SET search_path).
--   2. Run SECTION 1 (read-only) and review.
--   3. Run SECTION 2. It ends with ROLLBACK — check the "after" output, then
--      change the final ROLLBACK to COMMIT and run again.
-- Requires 031/032 to be applied (uses the release_bin_allocations trigger).
-- ============================================================================


-- ── SECTION 1 — DRY RUN (read-only) ────────────────────────────────────────
set search_path = gandhari_entreprises, public;

-- 1a. Drifted product/location pairs
select p.sku, p.name, l.name as location,
       sum(rs.quantity)                         as rack_allocated,
       coalesce(max(s.quantity), 0)             as on_hand,
       sum(rs.quantity) - coalesce(max(s.quantity), 0) as excess
from rack_stock rs
join racks r      on r.id = rs.rack_id
join products p   on p.id = rs.product_id
join locations l  on l.id = r.location_id
left join stock s on s.product_id = rs.product_id and s.location_id = r.location_id
group by p.sku, p.name, l.name, rs.product_id, r.location_id
having sum(rs.quantity) > coalesce(max(s.quantity), 0)
order by excess desc;

-- 1b. Planned per-rack releases (largest allocation first)
with alloc as (
  select rs.id, rs.product_id, r.location_id, r.code as rack_code, rs.quantity,
         coalesce(s.quantity, 0) as on_hand,
         sum(rs.quantity) over (partition by rs.product_id, r.location_id) as total,
         sum(rs.quantity) over (partition by rs.product_id, r.location_id
                                order by rs.quantity desc, r.code, rs.id
                                rows between unbounded preceding and 1 preceding) as before_me
  from rack_stock rs
  join racks r on r.id = rs.rack_id
  left join stock s on s.product_id = rs.product_id and s.location_id = r.location_id
  where rs.quantity > 0
)
select p.sku, l.name as location, a.rack_code, a.quantity as current_alloc,
       least(a.quantity, greatest(0, (a.total - a.on_hand) - coalesce(a.before_me, 0))) as will_release,
       a.quantity - least(a.quantity, greatest(0, (a.total - a.on_hand) - coalesce(a.before_me, 0))) as new_alloc
from alloc a
join products p  on p.id = a.product_id
join locations l on l.id = a.location_id
where a.total > a.on_hand
  and least(a.quantity, greatest(0, (a.total - a.on_hand) - coalesce(a.before_me, 0))) > 0
order by p.sku, l.name, a.quantity desc, a.rack_code;

-- 1c. Bins already exceeding their rack allocation
select p.sku, r.code as rack_code, sum(bs.quantity) as bin_allocated, max(rs.quantity) as rack_alloc
from bin_stock bs
join bins b on b.id = bs.bin_id
join racks r on r.id = b.rack_id
join products p on p.id = bs.product_id
left join rack_stock rs on rs.rack_id = b.rack_id and rs.product_id = bs.product_id
group by p.sku, r.code, bs.product_id, b.rack_id
having sum(bs.quantity) > coalesce(max(rs.quantity), 0);

reset search_path;


-- ── SECTION 2 — REPAIR (ends in ROLLBACK; switch to COMMIT when satisfied) ──
begin;

do $repair$
declare
  v_schema text := 'gandhari_entreprises';   -- <── schema to repair
  pr       record;
  a        record;
  v_excess numeric;
  v_take   numeric;
  v_pairs  int := 0;
  v_units  numeric := 0;
begin
  for pr in execute format($q$
      select rs.product_id, r.location_id,
             sum(rs.quantity) - coalesce((select quantity from %1$I.stock s
                                          where s.product_id = rs.product_id and s.location_id = r.location_id), 0) as excess
      from %1$I.rack_stock rs join %1$I.racks r on r.id = rs.rack_id
      group by rs.product_id, r.location_id
      having sum(rs.quantity) > coalesce((select quantity from %1$I.stock s
                                          where s.product_id = rs.product_id and s.location_id = r.location_id), 0)$q$, v_schema)
  loop
    v_pairs := v_pairs + 1;
    v_excess := pr.excess;
    for a in execute format($q$
        select rs.id, rs.quantity from %1$I.rack_stock rs join %1$I.racks r on r.id = rs.rack_id
        where rs.product_id = $1 and r.location_id = $2 and rs.quantity > 0
        order by rs.quantity desc, r.code asc, rs.id asc
        for update of rs$q$, v_schema) using pr.product_id, pr.location_id
    loop
      v_take := least(a.quantity, v_excess);
      -- the decrease fires release_bin_allocations (031) for this rack
      execute format('update %1$I.rack_stock set quantity = quantity - $1, updated_at = now() where id = $2', v_schema)
        using v_take, a.id;
      v_units := v_units + v_take;
      v_excess := v_excess - v_take;
      exit when v_excess <= 0;
    end loop;
  end loop;
  raise notice 'Repaired % product/location pair(s), released % unit(s) of rack allocation in %', v_pairs, v_units, v_schema;
end;
$repair$;

-- After: expect 0 rows
select count(*) as still_drifted
from (select rs.product_id, r.location_id
      from gandhari_entreprises.rack_stock rs join gandhari_entreprises.racks r on r.id = rs.rack_id
      group by rs.product_id, r.location_id
      having sum(rs.quantity) > coalesce((select quantity from gandhari_entreprises.stock s
                                          where s.product_id = rs.product_id and s.location_id = r.location_id), 0)) d;

rollback;   -- <── change to COMMIT once the output above looks right
