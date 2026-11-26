-- Rollback for 041_database_settings.sql — restores server defaults for the
-- named database only (new sessions). Usage: psql … -v db=stocklyte_production -f …
\set ON_ERROR_STOP 1
alter database :"db" reset idle_in_transaction_session_timeout;
alter database :"db" reset statement_timeout;
alter database :"db" reset log_min_duration_statement;
alter database :"db" reset log_lock_waits;
alter database :"db" reset track_io_timing;
