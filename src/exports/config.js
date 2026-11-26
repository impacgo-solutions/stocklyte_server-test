'use strict';
// Background export limits — all configurable per server capacity (.env).
const num = (k, d) => (process.env[k] !== undefined && process.env[k] !== '' && Number.isFinite(Number(process.env[k])) ? Number(process.env[k]) : d);

module.exports = {
  batchSize: num('EXPORT_BATCH_SIZE', 5000),                 // rows per cursor FETCH
  workerConcurrency: num('EXPORT_WORKER_CONCURRENCY', 2),    // jobs one worker process runs at once
  pollMs: num('EXPORT_POLL_MS', 5000),                       // fallback poll (LISTEN/NOTIFY wakes instantly)
  maxActivePerUser: num('EXPORT_MAX_ACTIVE_PER_USER', 3),    // queued + processing
  maxActivePerTenant: num('EXPORT_MAX_ACTIVE_PER_TENANT', 10),
  maxRunningPerTenant: num('EXPORT_MAX_RUNNING_PER_TENANT', 2), // processing at once (fairness)
  maxRows: num('EXPORT_MAX_ROWS', 3000000),
  maxFileBytes: num('EXPORT_MAX_FILE_BYTES', 1024 * 1024 * 1024), // 1 GB
  maxRangeDays: num('EXPORT_MAX_DATE_RANGE_DAYS', 1100),     // ~3 years per export
  jobTimeoutMs: num('EXPORT_JOB_TIMEOUT_MS', 30 * 60 * 1000), // whole job
  statementTimeoutMs: num('EXPORT_STATEMENT_TIMEOUT_MS', 5 * 60 * 1000), // any single FETCH / count
  maxAttempts: num('EXPORT_MAX_ATTEMPTS', 3),                // incl. the first try (transient errors only)
  staleMs: num('EXPORT_STALE_MS', 2 * 60 * 1000),            // no heartbeat for this long = worker died
  retentionHours: num('EXPORT_RETENTION_HOURS', 24),         // file kept for download
  sweepMs: num('EXPORT_SWEEP_MS', 10 * 60 * 1000),
};
