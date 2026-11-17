-- ============================================================================
-- 030 — public.cron_job_runs: once-per-day claim for scheduled jobs
-- ============================================================================
-- Used by src/utils/trialExpiryCron.js. On a multi-instance deployment every
-- instance fires the 08:00 cron. The job now (1) takes a Postgres advisory
-- lock (pg_try_advisory_lock) so two instances never run it concurrently, and
-- (2) claims today's run by inserting (job, run_date) here — an instance whose
-- clock is a few seconds behind can't re-send the reminder emails after the
-- first instance has finished and released the lock.
--
-- Public-schema only (not per tenant), so there is no template /
-- existing-tenants pair. Idempotent.
-- ============================================================================

create table if not exists public.cron_job_runs (
  job_name    text        not null,
  run_date    date        not null,
  started_at  timestamptz not null default now(),
  finished_at timestamptz,
  instance    text,
  primary key (job_name, run_date)
);
