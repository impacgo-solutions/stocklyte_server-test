'use strict';
// Background export worker. Runs as its own process (`npm run worker`), never
// inside API request handling. Queue = public.export_jobs (PostgreSQL):
//   * claim:  UPDATE … WHERE id = (SELECT … FOR UPDATE SKIP LOCKED) — a job is
//             processed by exactly one worker even with many worker processes;
//   * wake:   LISTEN export_jobs (instant) + a fallback poll;
//   * crash:  heartbeat every batch; the reaper requeues jobs whose worker
//             stopped heart-beating (bounded attempts), and removes .part files;
//   * expiry: the sweeper deletes files past their retention and marks jobs expired.
const os = require('os');
const { pool, assertValidSchemaName } = require('../utils/db');
const { getCompanySubscription, isExpired } = require('../utils/subscription');
const { DEFINITIONS, validateFilters } = require('./definitions');
const { createWriter } = require('./writers');
const storage = require('./storage');
const cfg = require('./config');

const WORKER_ID = `${os.hostname()}:${process.pid}:${Math.random().toString(36).slice(2, 8)}`;
const log = (msg, extra = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), worker: WORKER_ID, msg, ...extra }));

// Transient (retryable) PostgreSQL / network failures. Everything else —
// validation, authorization, size limits, timeouts — fails permanently.
const TRANSIENT = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', '57P01', '57P02', '57P03',
  '08000', '08003', '08006', '08001', '08004', '40001', '40P01', '53300', '53400']);
class PermanentError extends Error {}
class Cancelled extends Error {}
class Interrupted extends Error {}

const stats = { claimed: 0, completed: 0, failed: 0, retried: 0, cancelled: 0, rows: 0, bytes: 0, peakRss: 0 };

async function claim() {
  const { rows } = await pool.query(
    `update public.export_jobs j
     set status = 'processing', attempts = j.attempts + 1, locked_by = $1, heartbeat_at = now(),
         started_at = coalesce(j.started_at, now()), error = null, progress = 0, processed_records = 0
     where j.id = (
       select q.id from public.export_jobs q
       where q.status = 'queued' and q.run_after <= now()
         and (select count(*) from public.export_jobs r
              where r.tenant_schema = q.tenant_schema and r.status = 'processing') < $2
       order by q.run_after, q.created_at
       for update skip locked
       limit 1)
     returning j.*`,
    [WORKER_ID, cfg.maxRunningPerTenant]
  );
  return rows[0] || null;
}

// Tenant context is re-derived from the database, never trusted from the job
// payload alone: company must exist and be active, requester must still be an
// active user of THAT tenant, and the warehouse scope is recomputed from the
// requester's CURRENT role / warehouse (a demotion since the request narrows it).
async function revalidate(job) {
  assertValidSchemaName(job.tenant_schema);
  const company = await getCompanySubscription(job.tenant_schema);
  if (!company) throw new PermanentError('Company not found');
  if (isExpired(company)) throw new PermanentError('Company subscription is not active');
  const { rows } = await pool.query(
    `select role, location_id, is_active from "${job.tenant_schema}".admin_users where id = $1`, [job.requested_by]
  );
  const user = rows[0];
  if (!user || user.is_active === false) throw new PermanentError('Requesting user is no longer active');
  const scopeLoc = user.role === 'admin' || user.role === 'viewer' ? null : user.location_id;
  if (user.role !== 'admin' && user.role !== 'viewer' && !scopeLoc) throw new PermanentError('Requesting user has no assigned warehouse');
  return { scopeLoc };
}

async function heartbeat(job, patch) {
  const { rows } = await pool.query(
    `update public.export_jobs set heartbeat_at = now(), processed_records = $3, progress = $4,
       total_records = coalesce($5, total_records)
     where id = $1 and locked_by = $2 returning status`,
    [job.id, WORKER_ID, patch.processed, patch.progress, patch.total ?? null]
  );
  return rows[0] ? rows[0].status : 'lost';
}

async function notify(job, kind) {
  // At most one notification per job (notified_at guard), into the
  // requester's own tenant schema. No report contents in the message.
  const { rows } = await pool.query(
    'update public.export_jobs set notified_at = now() where id = $1 and notified_at is null returning id', [job.id]
  );
  if (!rows[0]) return;
  const def = DEFINITIONS[job.report_type];
  const name = def ? def.label : 'export';
  const title = kind === 'completed' ? 'Export ready' : 'Export failed';
  const message = kind === 'completed'
    ? `Your ${name} (${job.format.toUpperCase()}) is ready for download.`
    : `Your ${name} could not be generated. Please try again.`;
  try {
    await pool.query(
      `insert into "${job.tenant_schema}".notifications (user_id, type, title, message, body, related_export_id)
       values ($1, 'export', $2, $3, $3, $4)`,
      [job.requested_by, title, message, job.id]
    );
  } catch (err) {
    log('notification failed', { job: job.id, error: err.message });
  }
}

let stopping = false;

async function run(job) {
  const t0 = Date.now();
  const def = DEFINITIONS[job.report_type];
  const ext = job.format;
  const ref = storage.refFor(job, ext);
  let writer = null;
  let client = null;
  let processed = 0;
  try {
    if (!def) throw new PermanentError('Unknown report type');
    const filters = validateFilters(job.report_type, job.filters, { maxRangeDays: cfg.maxRangeDays });
    const { scopeLoc } = await revalidate(job);
    const { sql, params, context = {} } = def.build({ filters, scopeLoc, userId: job.requested_by });

    client = await pool.connect();
    // One consistent point-in-time snapshot for the whole file; read-only.
    await client.query('begin isolation level repeatable read read only');
    await client.query(`select set_config('search_path', $1, true)`, [`${job.tenant_schema}, public`]);
    await client.query(`select set_config('statement_timeout', $1, true)`, [String(cfg.statementTimeoutMs)]);

    let total = null;
    if (def.countable) {
      const { rows: [c] } = await client.query(`select count(*)::bigint as n from (${sql}) c`, params);
      total = Number(c.n);
      if (total > cfg.maxRows) {
        throw new PermanentError(`This export has ${total.toLocaleString('en-IN')} rows; the limit is ${cfg.maxRows.toLocaleString('en-IN')}. Narrow the filters.`);
      }
      await heartbeat(job, { processed: 0, progress: 0, total });
    }

    const { part } = await storage.prepare(ref);
    writer = createWriter(job.format, part, def.columns, def.label);
    // Server-side cursor: the database hands over one batch at a time.
    await client.query(`declare export_cur no scroll cursor for ${sql}`, params);
    for (;;) {
      if (stopping) throw new Interrupted('worker shutting down');
      if (Date.now() - t0 > cfg.jobTimeoutMs) throw new PermanentError('Export took too long — narrow the filters or use CSV');
      const { rows } = await client.query(`fetch forward ${Math.max(1, Math.floor(cfg.batchSize))} from export_cur`);
      if (!rows.length) break;
      for (const r of rows) await writer.write(def.map(r, context));
      processed += rows.length;
      if (processed > cfg.maxRows) throw new PermanentError(`Export exceeds the ${cfg.maxRows.toLocaleString('en-IN')}-row limit. Narrow the filters.`);
      if (writer.bytes > cfg.maxFileBytes) throw new PermanentError('Export file exceeds the size limit. Narrow the filters.');
      const progress = total ? Math.min(99, Math.floor((processed / total) * 100)) : 0;
      const st = await heartbeat(job, { processed, progress });
      if (st === 'cancelled') throw new Cancelled();
      if (st === 'lost') throw new Interrupted('job reclaimed');
      stats.peakRss = Math.max(stats.peakRss, process.memoryUsage().rss);
    }
    await client.query('close export_cur');
    await client.query('commit');
    client.release();
    client = null;

    await writer.finish();
    writer = null;
    // Only now, after the file is fully written, moved into place and
    // verified (size + checksum), may the job become COMPLETED.
    const { size, sha256 } = await storage.finalize(ref);
    if (size > cfg.maxFileBytes) { await storage.remove(ref); throw new PermanentError('Export file exceeds the size limit. Narrow the filters.'); }
    const fileName = `${job.report_type.replace(/_/g, '-')}-${new Date().toISOString().slice(0, 10)}-${job.id.slice(0, 8)}.${ext}`;
    const { rows: [done] } = await pool.query(
      `update public.export_jobs
       set status = 'completed', progress = 100, processed_records = $3, total_records = coalesce(total_records, $3),
           file_name = $4, file_size = $5, file_sha256 = $6, storage_ref = $7, completed_at = now(),
           expires_at = now() + ($8::numeric * interval '1 hour'), locked_by = null, error = null
       where id = $1 and locked_by = $2 and status = 'processing' returning *`,
      [job.id, WORKER_ID, processed, fileName, size, sha256, ref, cfg.retentionHours]
    );
    if (!done) { await storage.remove(ref); throw new Cancelled(); } // cancelled at the last moment
    stats.completed++; stats.rows += processed; stats.bytes += size;
    stats.peakRss = Math.max(stats.peakRss, process.memoryUsage().rss);
    log('export completed', { job: job.id, tenant: job.tenant_schema, type: job.report_type, format: ext, rows: processed, bytes: size, ms: Date.now() - t0, queue_wait_ms: new Date(job.started_at) - new Date(job.created_at), peak_rss_mb: Math.round(stats.peakRss / 1048576) });
    await notify(done, 'completed');
  } catch (err) {
    if (writer) await writer.abort().catch(() => {});
    if (client) { await client.query('rollback').catch(() => {}); client.release(); client = null; }
    await storage.remove(ref).catch(() => {}); // never leave partial files behind
    await settleFailure(job, err, processed);
  }
}

async function settleFailure(job, err, processed) {
  if (err instanceof Cancelled) {
    stats.cancelled++;
    await pool.query(`update public.export_jobs set locked_by = null where id = $1`, [job.id]);
    log('export cancelled', { job: job.id });
    return;
  }
  if (err instanceof Interrupted) {
    // Shutdown / reclaimed: put it back without consuming an attempt.
    await pool.query(
      `update public.export_jobs set status = 'queued', attempts = greatest(attempts - 1, 0), locked_by = null, run_after = now()
       where id = $1 and status = 'processing' and locked_by = $2`, [job.id, WORKER_ID]
    );
    log('export interrupted, requeued', { job: job.id, reason: err.message });
    return;
  }
  const transient = !(err instanceof PermanentError) && TRANSIENT.has(err.code) && err.status === undefined;
  const message = err instanceof PermanentError || (err.status && err.status < 500)
    ? err.message
    : 'The export could not be generated because of a temporary problem.';
  if (transient && job.attempts < job.max_attempts) {
    const backoffS = 10 * 2 ** (job.attempts - 1); // 10 s, 20 s, 40 s …
    stats.retried++;
    await pool.query(
      `update public.export_jobs set status = 'queued', locked_by = null, run_after = now() + ($2::int * interval '1 second'),
         error = $3, progress = 0, processed_records = 0
       where id = $1`, [job.id, backoffS, `Retrying after a temporary error (attempt ${job.attempts} of ${job.max_attempts})`]
    );
    log('export retry scheduled', { job: job.id, attempt: job.attempts, backoff_s: backoffS, code: err.code });
    return;
  }
  stats.failed++;
  const { rows: [failed] } = await pool.query(
    `update public.export_jobs set status = 'failed', locked_by = null, completed_at = now(), error = $2, processed_records = $3
     where id = $1 and status = 'processing' returning *`, [job.id, message, processed]
  );
  log('export failed', { job: job.id, permanent: !transient, code: err.code, error: String(err.message).slice(0, 200) });
  if (failed) await notify(failed, 'failed');
}

// Requeue (or fail) jobs whose worker died mid-way; clean their partial files.
async function reap() {
  const { rows } = await pool.query(
    `update public.export_jobs
     set status = case when attempts >= max_attempts then 'failed' else 'queued' end,
         error = case when attempts >= max_attempts then 'The export was interrupted repeatedly and was stopped.' else 'Resumed after an interruption' end,
         locked_by = null, run_after = now(), completed_at = case when attempts >= max_attempts then now() end
     where status = 'processing' and heartbeat_at < now() - ($1::numeric * interval '1 millisecond')
     returning *`, [cfg.staleMs]
  );
  for (const j of rows) {
    await storage.remove(storage.refFor(j, j.format)).catch(() => {});
    log('reaped stale job', { job: j.id, now: j.status });
    if (j.status === 'failed') await notify(j, 'failed');
  }
}

// Delete files past retention; mark those jobs expired.
async function sweep() {
  const { rows } = await pool.query(
    `update public.export_jobs set status = 'expired', storage_ref = null
     where status = 'completed' and expires_at < now() returning id, tenant_schema, created_at, format`
  );
  for (const j of rows) await storage.remove(storage.refFor(j, j.format)).catch(() => {});
  if (rows.length) log('expired exports removed', { count: rows.length });
}

/**
 * Starts the worker loop. Returns { stop() } — stop() stops claiming, lets
 * in-flight jobs requeue themselves (Interrupted) and resolves when idle.
 */
function startWorker({ concurrency = cfg.workerConcurrency } = {}) {
  stopping = false;
  let running = 0;
  let wake = null;
  const idle = [];
  const kick = () => { if (wake) { const w = wake; wake = null; w(); } };

  const listener = (async () => {
    try {
      const c = await pool.connect();
      await c.query('listen export_jobs');
      c.on('notification', kick);
      return c;
    } catch (err) {
      log('listen failed (polling only)', { error: err.message });
      return null;
    }
  })();

  async function slot() {
    while (!stopping) {
      let job = null;
      try { job = await claim(); } catch (err) { log('claim failed', { error: err.message }); }
      if (!job) {
        await new Promise((r) => { wake = r; setTimeout(r, cfg.pollMs).unref(); });
        continue;
      }
      stats.claimed++;
      running++;
      try { await run(job); } finally { running--; if (!running) idle.splice(0).forEach((r) => r()); }
    }
  }

  const loops = Array.from({ length: Math.max(1, concurrency) }, slot);
  const reaper = setInterval(() => reap().catch((e) => log('reap failed', { error: e.message })), Math.max(5000, Math.floor(cfg.staleMs / 2)));
  const sweeper = setInterval(() => sweep().catch((e) => log('sweep failed', { error: e.message })), cfg.sweepMs);
  const metrics = setInterval(() => {
    const m = process.memoryUsage();
    const cpu = process.cpuUsage();
    log('worker metrics', { ...stats, running, rss_mb: Math.round(m.rss / 1048576), heap_mb: Math.round(m.heapUsed / 1048576), cpu_user_s: Math.round(cpu.user / 1e6), cpu_system_s: Math.round(cpu.system / 1e6) });
  }, 60000);
  for (const t of [reaper, sweeper, metrics]) t.unref();
  reap().catch(() => {});
  sweep().catch(() => {});
  log('export worker started', { concurrency, batch: cfg.batchSize, storage: storage.ROOT });

  return {
    async stop() {
      stopping = true;
      clearInterval(reaper); clearInterval(sweeper); clearInterval(metrics);
      kick();
      if (running) await new Promise((r) => idle.push(r));
      await Promise.allSettled(loops);
      const c = await listener;
      if (c) { await c.query('unlisten export_jobs').catch(() => {}); c.release(); }
    },
    stats,
    id: WORKER_ID,
  };
}

module.exports = { startWorker, reap, sweep, stats, WORKER_ID, _internals: { claim, run, revalidate } };
