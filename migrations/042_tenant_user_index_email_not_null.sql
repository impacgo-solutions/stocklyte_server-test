-- ============================================================================
-- 042 — public.tenant_user_index.email: NOT NULL
-- ============================================================================
-- Login resolves a tenant user by email alone. A row with email NULL is a user
-- who exists but can never sign in, and it is invisible to the "email already
-- used?" check, which is how krish@gmail.com and saikumar@gmail.com each ended
-- up as users in two companies (029 left them NULL with "resolve manually";
-- resolved 2026-11-26 by giving the newer duplicate a +alias email).
--
-- After this, every login entry must carry its email. Application code writes
-- the entry in the same transaction as the admin_users row
-- (src/utils/userAccounts.js registerLogin), so a failure leaves neither.
--
-- Idempotent. Refuses (and changes nothing) while any NULL rows remain; list
-- them with:  select user_id, schema_name from public.tenant_user_index where email is null;
-- ============================================================================

do $$
declare v_nulls int;
begin
  select count(*) into v_nulls from public.tenant_user_index where email is null;
  if v_nulls > 0 then
    raise exception 'tenant_user_index has % row(s) with NULL email; resolve them before applying 042', v_nulls;
  end if;
end $$;

alter table public.tenant_user_index alter column email set not null;

-- Rollback:
--   alter table public.tenant_user_index alter column email drop not null;
