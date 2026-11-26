# Background report exports (Excel / CSV)

Large reports are no longer built inside an HTTP request. The API **queues a
job and returns immediately**; a separate **worker process** streams the data
from PostgreSQL into an `.xlsx` or `.csv` file; the user is notified and
downloads it through an authorized endpoint.

```
Flutter ──POST /exports──▶ API ──insert + pg_notify──▶ public.export_jobs
   ▲                                                      │ FOR UPDATE SKIP LOCKED
   │ poll GET /exports/:id (2 s → 15 s)                    ▼
   │                                               worker (npm run worker)
   │                                   REPEATABLE READ snapshot, DECLARE cursor,
   │                                   FETCH 5,000 → streaming CSV / XLSX writer
   │                                                      │ .part → rename → sha256
   └──GET /exports/:id/download◀── private storage ◀──────┘   + in-app notification
```

No new infrastructure: the queue is a PostgreSQL table (no Redis/BullMQ
required), files live on a private local directory.

## 1. Run it

| Process | Command | Notes |
|---|---|---|
| API | `npm start` | unchanged |
| Worker | `npm run worker` | one or more instances; safe to run several |
| Dev shortcut | `EXPORT_WORKER_INPROCESS=true` | starts the worker inside the API process (local dev only) |

Migration **`039_export_jobs.sql`** must be applied first (additive and
idempotent: new `public.export_jobs` table; per tenant + template,
`notifications.related_export_id` and type `export`). No existing data is
modified.

## 2. API

All routes: `authenticate` + `checkSubscription`, base `/api/v1/exports`.

| Method | Path | Result |
|---|---|---|
| POST | `/` `{report_type, format: csv\|xlsx, filters}` | **202** `{job_id, status:"queued"}`; **200** + `deduped:true` if an identical job is already active; **400** invalid filter; **429** limits |
| GET | `/?limit=&cursor=` | export history (own jobs; tenant admin: all), cursor-paginated |
| GET | `/:id` | status, `progress` 0–100, `processed_records`, `total_records`, `file_name`, `expires_at` |
| GET | `/:id/download` | streams the file; **409** not ready, **410** expired, **404** not yours |
| POST | `/:id/cancel` | cancel a queued/processing job |
| POST | `/:id/retry` | new job with the same parameters |

### Report types

| `report_type` | Same data as | Filters (unknown keys → 400) |
|---|---|---|
| `transactions` | Stock activity / Damaged / Reports hub CSV | `product_id category_id type location_id rack_id performed_by from_date to_date tz` |
| `current_stock` | Current stock report | `location_id cluster_id category_id product_id status search` |
| `transfers` | Transfer report | `status location_id cluster_id product_id from_date to_date q` |
| `product_requests` | Product requests report | `status product_id category_id location_id cluster_id from_date to_date tz` |
| `predictions` | Product predictions | `location_id category_id product_id q risk horizon lookback` |

The SQL, columns and filter builders are **reused from the existing report /
CSV endpoints** (`src/exports/definitions.js`), so an export always matches
what the screen shows. Warehouse scope (manager/staff) is recomputed by the
worker from the user's *current* role, not trusted from the request.

## 3. Guarantees

- **Consistent snapshot** — one `REPEATABLE READ READ ONLY` transaction per
  export; rows written during the export never appear half-way.
- **Constant memory** — server-side cursor, 5,000-row batches, streaming
  writers with back-pressure. 10 lakh rows: worker peak RSS ≈ 280–330 MB.
- **Excel limits** — sheets split automatically at 1,048,576 rows; numbers and
  dates are typed cells.
- **CSV safety** — UTF-8 BOM; text starting with `= + - @ TAB CR` is prefixed
  with `'` (formula-injection protection).
- **Crash safety** — heartbeat after every batch; a job whose worker died is
  re-queued after `EXPORT_STALE_MS`; files are written as `.part` and only
  renamed when complete; checksum stored.
- **Retries** — transient errors (connection loss, deadlock, serialization)
  retry with backoff up to `EXPORT_MAX_ATTEMPTS`; permanent errors fail once
  with a clean message (no stack traces / SQL to the client).
- **Notifications** — exactly one in-app notification per job (`notified_at`
  guard), type `export`, `related_export_id` = job id. No report data in it.
- **Expiry** — files are deleted after `EXPORT_RETENTION_HOURS` (default 24 h)
  by the sweeper; download then returns 410.

## 4. Security

- Job ids are random UUIDs; every read is filtered by tenant **and** owner
  (tenant admins see their tenant's jobs). Other tenants get 404, not 403.
- Storage paths are internal (`<tenant>/<yyyy-mm>/<jobId>.<ext>` under
  `EXPORT_STORAGE_DIR`), never returned to clients, and traversal-guarded.
- Downloads: `Cache-Control: private, no-store`, `Content-Disposition:
  attachment`.
- Per-user / per-tenant limits and dedupe stop accidental floods.
- The storage directory must **not** be web-served. Back it with a private
  volume; for several API hosts use a shared private volume (or swap
  `src/exports/storage.js` for object storage with signed URLs — same 5
  functions).

## 5. Configuration (`.env`)

| Variable | Default | Meaning |
|---|---|---|
| `EXPORT_WORKER_INPROCESS` | `false` | run worker inside API (dev) |
| `EXPORT_STORAGE_DIR` | `<project>/storage/exports` | private file root |
| `EXPORT_BATCH_SIZE` | 5000 | rows per FETCH |
| `EXPORT_WORKER_CONCURRENCY` | 2 | jobs per worker process |
| `EXPORT_POLL_MS` | 5000 | fallback poll (NOTIFY wakes instantly) |
| `EXPORT_MAX_ACTIVE_PER_USER` | 3 | queued + processing |
| `EXPORT_MAX_ACTIVE_PER_TENANT` | 10 | |
| `EXPORT_MAX_RUNNING_PER_TENANT` | 2 | fairness between tenants |
| `EXPORT_MAX_ROWS` | 3,000,000 | per export |
| `EXPORT_MAX_FILE_BYTES` | 1 GB | |
| `EXPORT_MAX_DATE_RANGE_DAYS` | 1100 | |
| `EXPORT_JOB_TIMEOUT_MS` | 30 min | whole job |
| `EXPORT_STATEMENT_TIMEOUT_MS` | 5 min | any single query |
| `EXPORT_MAX_ATTEMPTS` | 3 | transient errors only |
| `EXPORT_STALE_MS` | 2 min | no heartbeat → re-queue |
| `EXPORT_RETENTION_HOURS` | 24 | download window |
| `EXPORT_SWEEP_MS` | 10 min | expiry sweep interval |

## 6. Monitoring

- `GET /api/v1/admin/exports/stats` (super admin): totals by status, last
  24 h, average processing and queue wait, records exported, bytes stored,
  largest file.
- The worker logs one JSON line per completed export (type, format, rows,
  MB, ms, queue wait, peak RSS) and a metrics line every 60 s.

## 7. Flutter

- `lib/core/exports/export_controller.dart` — format sheet (Excel / CSV),
  `startReportExport(...)`, polling with backoff, app-wide SnackBar with a
  **Download** action (`rootMessengerKey` in `app.dart`), `downloadBytes`
  (browser download on web, documents folder elsewhere).
- All 7 former "Export CSV" buttons now queue a background job with the
  screen's current filters.
- Tapping an `export` notification checks the job and downloads it (or says
  expired / not ready / failed).

## 8. Deployment & rollback

1. Apply `039_export_jobs.sql` (TEST first, then production).
2. Deploy the API; start `npm run worker` under the same process manager
   (pm2/systemd) with the same `.env`.
3. Create the private storage directory, writable by the worker, readable by
   the API.

Rollback: stop the worker and deploy the previous API. The table and
nullable column from 039 are harmless if left; the legacy `/…/export/csv`
endpoints are still in place.
