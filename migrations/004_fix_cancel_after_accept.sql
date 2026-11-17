-- ============================================================================
-- FIX: cancelling an ACCEPTED product request stranded stock
-- ============================================================================
-- Context
--   accept_product_request (status 'assigned' -> 'accepted') debits the
--   accepting location's `quantity` and parks the units as `in_transit_quantity`
--   at the requester's source location. The old cancel_product_request only
--   reversed the reservation for status 'assigned' and did NOTHING for
--   'accepted', so cancelling after acceptance left:
--     * the accepting location short by `quantity`, and
--     * phantom `in_transit_quantity` at the source that could never be received.
--   (Reproduced live: accept 2 units -> source 3->1, requester in_transit 0->2;
--    cancel -> status 'cancelled' but neither value restored.)
--
-- This migration makes cancel reverse an accepted request, returning the stock.
--
-- SAFETY / HOW TO APPLY
--   1. Run on the TEST database first and verify with the query at the bottom.
--   2. It is idempotent (CREATE OR REPLACE) and touches only the function body,
--      not data. Run AFTER 001/002/003.
--   3. Then apply to production during a quiet window.
--
-- LIMITATION: this reverses the common single-accept path. If you use multi-hop
-- routing where a request can be partially fulfilled across several locations,
-- review before relying on cancel there.
-- ============================================================================

-- ── 1. Template (used when provisioning NEW tenants) ────────────────────────
create or replace function template.cancel_product_request(
  p_request_id uuid,
  p_cancelled_by uuid,
  p_reason text default null
)
returns void
language plpgsql
set search_path to 'template', 'public'
as $$
declare
  v_req record;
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
    update template.stock
      set quantity = quantity + v_req.quantity
      where product_id = v_req.product_id and location_id = v_req.current_target_location_id;

    update template.stock
      set in_transit_quantity = greatest(0, in_transit_quantity - v_req.quantity)
      where product_id = v_req.product_id and location_id = v_req.source_location_id;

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
$$;

-- ── 2. Every EXISTING tenant schema ─────────────────────────────────────────
do $outer$
declare
  r record;
begin
  for r in select schema_name from public.companies loop
    raise notice 'Fixing cancel_product_request for tenant: %', r.schema_name;
    execute format($f$
      create or replace function %1$I.cancel_product_request(
        p_request_id uuid, p_cancelled_by uuid, p_reason text default null
      ) returns void language plpgsql
      set search_path to %1$I, public
      as $body$
      declare v_req record;
      begin
        select * into v_req from %1$I.product_requests where id = p_request_id for update;
        if v_req is null then raise exception 'Request not found'; end if;
        if v_req.status in ('fulfilled','exhausted','cancelled') then
          raise exception 'Request is already finalized (status: %%)', v_req.status;
        end if;

        if v_req.status = 'assigned' and v_req.current_target_location_id is not null then
          update %1$I.stock set reserved_quantity = greatest(0, reserved_quantity - v_req.quantity)
            where product_id = v_req.product_id and location_id = v_req.current_target_location_id;
          update %1$I.product_request_routes
            set status='rejected', decided_by=p_cancelled_by,
                decision_note=coalesce(p_reason,'Cancelled by requester'), decided_at=now()
            where request_id=p_request_id and target_location_id=v_req.current_target_location_id and status='pending';

        elsif v_req.status = 'accepted' and v_req.current_target_location_id is not null then
          update %1$I.stock set quantity = quantity + v_req.quantity
            where product_id = v_req.product_id and location_id = v_req.current_target_location_id;
          update %1$I.stock set in_transit_quantity = greatest(0, in_transit_quantity - v_req.quantity)
            where product_id = v_req.product_id and location_id = v_req.source_location_id;
          insert into %1$I.stock_transactions
            (product_id, from_location_id, to_location_id, transaction_type, quantity, note, performed_by, related_request_id)
          values
            (v_req.product_id, v_req.source_location_id, v_req.current_target_location_id, 'transfer', v_req.quantity,
             coalesce(p_reason,'Request cancelled after acceptance — stock returned'), p_cancelled_by, p_request_id);
        end if;

        update %1$I.product_requests
          set status='cancelled', cancelled_by=p_cancelled_by, cancelled_reason=p_reason,
              updated_at=now(), resolved_at=now()
          where id=p_request_id;
        insert into %1$I.product_request_status_history (request_id, from_status, to_status, performed_by, note)
        values (p_request_id, v_req.status, 'cancelled', p_cancelled_by, p_reason);
      end;
      $body$;
    $f$, r.schema_name);
  end loop;
end;
$outer$;

-- ── 3. Verify (run after applying) ──────────────────────────────────────────
-- Pick a product with stock at two locations, create a request, accept it, note
-- quantities, cancel it, and confirm the accepting location's quantity and the
-- source's in_transit_quantity both return to their pre-accept values.
--   select location_id, quantity, in_transit_quantity, reserved_quantity
--   from <schema>.stock where product_id = '<id>' order by location_id;
