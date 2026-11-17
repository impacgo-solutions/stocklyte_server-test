-- 026_password_reset_tokens.sql
-- Forgot-password / reset-password flow (POST /auth/forgot-password, POST /auth/reset-password).
--
-- Lives in `public`, not in each tenant schema: a reset request arrives
-- unauthenticated with only an email, and the email -> (user_id, tenant schema)
-- lookup is public.tenant_user_index (which is also how /auth/login resolves a
-- tenant user). Keying the token on tenant_user_index.user_id (with ON DELETE
-- CASCADE) means one table covers every tenant and tokens disappear with the user
-- (and, through tenant_user_index -> companies, with the tenant).
--
-- Only a SHA-256 hash of the token is stored; the raw token exists solely in the
-- emailed link. Tokens are single-use (used_at) and short-lived (expires_at).
--
-- tenant_user_index.password_changed_at lets /auth/refresh reject refresh tokens
-- issued before the last password reset (refresh tokens are otherwise stateless JWTs).
--
-- Idempotent: safe to run more than once.

create table if not exists public.password_reset_tokens (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references public.tenant_user_index(user_id) on delete cascade,
  schema_name  text not null,
  token_hash   text not null,
  expires_at   timestamptz not null,
  used_at      timestamptz,
  requested_ip text,
  created_at   timestamptz not null default now()
);

create unique index if not exists password_reset_tokens_token_hash_idx
  on public.password_reset_tokens (token_hash);
create index if not exists password_reset_tokens_user_id_idx
  on public.password_reset_tokens (user_id);
create index if not exists password_reset_tokens_expires_at_idx
  on public.password_reset_tokens (expires_at);

alter table public.tenant_user_index
  add column if not exists password_changed_at timestamptz;
