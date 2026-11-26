'use strict';
// API side of background exports: validate, enforce limits, de-duplicate,
// enqueue (returns immediately), and read job state for the requester.
const crypto = require('crypto');
const { pool, assertValidSchemaName } = require('../utils/db');
const { scopeLocationId } = require('../utils/reportScope');
const { DEFINITIONS, validateFilters } = require('./definitions');
const cfg = require('./config');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FORMATS = ['csv', 'xlsx'];

// Columns a client may see (never storage_ref, locks or internal ids).
const PUBLIC_COLS = `j.id, j.module, j.report_type, j.format, j.filters, j.status, j.progress, j.total_records,
  j.processed_records, j.file_name, j.file_size, j.error, j.attempts, j.requested_by, j.created_at, j.started_at,
  j.completed_at, j.expires_at`;

function stable(obj) {
  return JSON.stringify(Object.keys(obj).sort().reduce((o, k) => { o[k] = obj[k]; return o; }, {}));
}

function present(row) {
  if (!row) return row;
  const def = DEFINITIONS[row.report_type];
  const expired = row.status === 'expired' || (row.status === 'completed' && row.expires_at && new Date(row.expires_at) < new Date());
  return {
    job_id: row.id,
    name: def ? def.label : row.report_type,
    module: row.module,
    report_type: row.report_type,
    format: row.format,
    filters: row.filters,
    status: expired ? 'expired' : row.status,
    progress: row.progress,
    total_records: row.total_records,
    processed_records: row.processed_records,
    file_name: row.file_name,
    file_size: row.file_size,
    error: row.error,
    requested_by: row.requested_by,
    requested_by_name: row.requested_by_name ?? undefined,
    created_at: row.created_at,
    started_at: row.started_at,
    completed_at: row.completed_at,
    expires_at: row.expires_at,
    download_url: row.status === 'completed' && !expired ? `/exports/${row.id}/download` : null,
  };
}

/** POST /exports — returns { job, deduped } without generating anything. */
async function createJob(req, body) {
  const { report_type: reportType, format = 'xlsx' } = body || {};
  const def = DEFINITIONS[reportType];
  if (!def) throw Object.assign(new Error(`report_type must be one of: ${Object.keys(DEFINITIONS).join(', ')}`), { status: 400 });
  if (!FORMATS.includes(format)) throw Object.assign(new Error('format must be csv or xlsx'), { status: 400 });
  const filters = validateFilters(reportType, body.filters, { maxRangeDays: cfg.maxRangeDays });
  // Same warehouse rule as the report screens (manager/staff: own warehouse;
  // throws 403 when they have none). Re-checked by the worker at run time.
  const scopeLoc = scopeLocationId(req);
  const tenant = req.user.tenant_schema;
  assertValidSchemaName(tenant);
  const userId = req.user.id;
  const dedupeKey = crypto.createHash('sha1').update(`${reportType}|${format}|${scopeLoc || 'all'}|${stable(filters)}`).digest('hex');

  const client = await pool.connect();
  try {
    await client.query('begin');
    // Serialize per user so the limit check and the insert are atomic.
    await client.query('select pg_advisory_xact_lock(hashtext($1))', [`export:${tenant}:${userId}`]);
    const { rows: dup } = await client.query(
      `select ${PUBLIC_COLS} from public.export_jobs j
       where j.tenant_schema = $1 and j.requested_by = $2 and j.dedupe_key = $3 and j.status in ('queued', 'processing')`,
      [tenant, userId, dedupeKey]
    );
    if (dup[0]) { await client.query('commit'); return { job: present(dup[0]), deduped: true }; }
    const { rows: [lim] } = await client.query(
      `select count(*) filter (where requested_by = $2)::int as mine, count(*)::int as tenant
       from public.export_jobs where tenant_schema = $1 and status in ('queued', 'processing')`,
      [tenant, userId]
    );
    if (lim.mine >= cfg.maxActivePerUser) {
      throw Object.assign(new Error(`You already have ${lim.mine} exports in progress — wait for one to finish`), { status: 429 });
    }
    if (lim.tenant >= cfg.maxActivePerTenant) {
      throw Object.assign(new Error('Too many exports are in progress for your company — try again shortly'), { status: 429 });
    }
    const { rows: [job] } = await client.query(
      `insert into public.export_jobs
         (tenant_schema, requested_by, requester_role, scope_location_id, module, report_type, format, filters, dedupe_key, max_attempts)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       returning ${PUBLIC_COLS.replace(/j\./g, '')}`,
      [tenant, userId, req.user.role, scopeLoc, def.module, reportType, format, filters, dedupeKey, cfg.maxAttempts]
    );
    await client.query(`select pg_notify('export_jobs', $1)`, [job.id]); // wake a worker (delivered on commit)
    await client.query('commit');
    return { job: present(job), deduped: false };
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// A user sees their own jobs; a tenant admin sees every job in the tenant.
function visibility(req, params) {
  params.push(req.user.tenant_schema);
  let where = `where j.tenant_schema = $${params.length}`;
  if (req.user.role !== 'admin') { params.push(req.user.id); where += ` and j.requested_by = $${params.length}`; }
  return where;
}

/** Job row the caller may access, or null (unknown / other user / other tenant = indistinguishable). */
async function getJob(req, id, { internal = false } = {}) {
  if (!UUID_RE.test(String(id))) return null;
  const params = [id];
  const where = visibility(req, params);
  const { rows } = await pool.query(
    `select ${PUBLIC_COLS}${internal ? ', j.storage_ref, j.tenant_schema' : ''} from public.export_jobs j ${where} and j.id = $1`,
    params
  );
  return rows[0] || null;
}

async function cancelJob(req, id) {
  const job = await getJob(req, id);
  if (!job) return null;
  const { rows } = await pool.query(
    `update public.export_jobs set status = 'cancelled', completed_at = now()
     where id = $1 and status in ('queued', 'processing') returning ${PUBLIC_COLS.replace(/j\./g, '')}`,
    [id]
  );
  return rows[0] ? present(rows[0]) : present(job);
}

async function retryJob(req, id) {
  const job = await getJob(req, id);
  if (!job) return null;
  if (!['failed', 'cancelled', 'expired'].includes(present(job).status)) {
    throw Object.assign(new Error('Only failed, cancelled or expired exports can be retried'), { status: 409 });
  }
  // A fresh job with the same parameters (validated and limited again).
  return createJob(req, { report_type: job.report_type, format: job.format, filters: job.filters });
}

module.exports = { createJob, getJob, cancelJob, retryJob, present, visibility, PUBLIC_COLS, UUID_RE };
