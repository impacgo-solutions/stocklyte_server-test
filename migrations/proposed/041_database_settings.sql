-- ============================================================================
-- 041 (PROPOSED — NOT APPLIED; requires approval) — per-DATABASE safety and
-- observability settings for StockLyte (OPTIMIZATION.txt §9 / §12).
-- ============================================================================
-- Scope: ALTER DATABASE … SET only affects NEW sessions connected to the named
-- database. The PostgreSQL server is shared with other applications
-- (impacgo_*, calviq_*, farmyieldiq_*, keycloak…); nothing here touches them,
-- and nothing here needs a server restart. Existing sessions keep their
-- settings until they reconnect (the API pool recycles idle connections after
-- PG_IDLE_TIMEOUT_MS, default 10 s).
--
-- Run (TEST first, then production), as the database owner / superuser:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -v db=stocklyte_test -f migrations/proposed/041_database_settings.sql
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -v db=stocklyte_production -f migrations/proposed/041_database_settings.sql
-- Rollback: migrations/proposed/041_database_settings_rollback.sql (same -v db=…)
-- ============================================================================
\set ON_ERROR_STOP 1

-- A session that opened a transaction and went silent (crashed client, network
-- drop) holds locks and blocks VACUUM forever today (setting = 0). 60 s is far
-- above any StockLyte request; the API never idles inside a transaction.
alter database :"db" set idle_in_transaction_session_timeout = '60s';

-- Upper bound for any single statement from the API. The slowest measured API
-- statement at 10 lakh transactions is ~1.2 s. The export worker already sets
-- its own (EXPORT_STATEMENT_TIMEOUT_MS = 5 min) with SET LOCAL, which overrides
-- this. Operators running long maintenance can `set statement_timeout = 0`.
alter database :"db" set statement_timeout = '60s';

-- Slow-query visibility without pg_stat_statements: every statement slower than
-- 500 ms is written to the PostgreSQL log with its duration.
alter database :"db" set log_min_duration_statement = '500ms';

-- Lock waits longer than deadlock_timeout (1 s) are logged — shows contention.
alter database :"db" set log_lock_waits = on;

-- Adds I/O time to EXPLAIN (ANALYZE, BUFFERS) and pg_stat_* for this DB only.
alter database :"db" set track_io_timing = on;

-- Verify:
--   select unnest(setconfig) from pg_db_role_setting
--   where setdatabase = (select oid from pg_database where datname = :'db') and setrole = 0;
