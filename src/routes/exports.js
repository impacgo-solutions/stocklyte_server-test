'use strict';
// Background report exports (REPORTS.txt). Generation happens in the worker
// process (src/worker.js); these endpoints only create / read / cancel jobs
// and stream finished files to authorized users.
//
//   POST /exports                 { report_type, format: csv|xlsx, filters }  -> 202 { job_id, status }
//   GET  /exports?limit=&cursor=  export history (own jobs; tenant admin: all), cursor-paginated
//   GET  /exports/:id             status / progress
//   GET  /exports/:id/download    the file (completed, not expired, authorized)
//   POST /exports/:id/cancel
//   POST /exports/:id/retry       new job with the same parameters
const router = require('express').Router();
const authenticate = require('../middleware/auth');
const checkSubscription = require('../middleware/checkSubscription');
const { ok, fail, PAGE_SIZES } = require('../utils/response');
const { keysetPage, sendKeyset } = require('../utils/keyset');
const { pool } = require('../utils/db');
const service = require('../exports/service');
const storage = require('../exports/storage');

router.use(authenticate, checkSubscription);

router.post('/', async (req, res) => {
  try {
    const { job, deduped } = await service.createJob(req, req.body);
    return res.status(deduped ? 200 : 202).json({
      success: true,
      message: deduped ? 'An identical export is already in progress' : 'Export job created successfully',
      data: { ...job, deduped },
    });
  } catch (err) {
    return fail(res, err, err.status || 400);
  }
});

router.get('/', async (req, res) => {
  try {
    const params = [];
    const where = service.visibility(req, params);
    // tenant schema already validated by auth (JWT) + checkSubscription.
    const page = await keysetPage(pool, {
      baseSql: `select ${service.PUBLIC_COLS}, u.full_name as requested_by_name
                from public.export_jobs j
                left join "${req.user.tenant_schema}".admin_users u on u.id = j.requested_by
                ${where}`,
      params,
      countSql: `select count(*)::int as count from public.export_jobs j ${where}`,
      countParams: params,
      keys: [{ col: 'created_at', dir: 'desc', type: 'timestamptz' }, { col: 'id', dir: 'desc', type: 'uuid' }],
      sortId: 'exports',
      query: req.query,
      sizes: PAGE_SIZES.default,
    });
    return sendKeyset(res, page, {}, (rows) => rows.map(service.present));
  } catch (err) {
    return fail(res, err, err.status || 400);
  }
});

router.get('/:id', async (req, res) => {
  const job = await service.getJob(req, req.params.id);
  if (!job) return fail(res, 'Export not found', 404);
  return ok(res, service.present(job));
});

router.get('/:id/download', async (req, res) => {
  const job = await service.getJob(req, req.params.id, { internal: true });
  if (!job) return fail(res, 'Export not found', 404);
  const shown = service.present(job);
  if (shown.status === 'expired') return fail(res, 'This export has expired — please export again', 410);
  if (job.status !== 'completed' || !job.storage_ref) return fail(res, `Export is ${shown.status}, not ready to download`, 409);
  if (!(await storage.exists(job.storage_ref))) return fail(res, 'Export file is no longer available — please export again', 410);
  const type = job.format === 'xlsx'
    ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    : 'text/csv; charset=utf-8';
  res.setHeader('Content-Type', type);
  res.setHeader('Content-Length', String(job.file_size));
  res.setHeader('Content-Disposition', `attachment; filename="${job.file_name}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  storage.readStream(job.storage_ref)
    .on('error', () => { if (!res.headersSent) fail(res, 'Export file could not be read', 500); else res.destroy(); })
    .pipe(res);
});

router.post('/:id/cancel', async (req, res) => {
  const job = await service.cancelJob(req, req.params.id);
  if (!job) return fail(res, 'Export not found', 404);
  return ok(res, job);
});

router.post('/:id/retry', async (req, res) => {
  try {
    const result = await service.retryJob(req, req.params.id);
    if (!result) return fail(res, 'Export not found', 404);
    return res.status(202).json({ success: true, data: { ...result.job, deduped: result.deduped } });
  } catch (err) {
    return fail(res, err, err.status || 400);
  }
});

module.exports = router;
