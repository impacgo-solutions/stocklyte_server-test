'use strict';
// Background export worker process — run separately from the API:
//   npm run worker
// Shares the API's code, .env and database pool settings, but never handles
// HTTP requests. Run one or more instances; jobs are claimed with
// FOR UPDATE SKIP LOCKED so no job is processed twice.
require('dotenv').config();
// Identify worker connections separately from the API in pg_stat_activity.
if (!process.env.PG_APPLICATION_NAME) process.env.PG_APPLICATION_NAME = 'stocklyte-worker';

for (const key of ['DATABASE_URL']) {
  if (!process.env[key]) {
    console.error(`[worker] Missing required environment variable: ${key}`);
    process.exit(1);
  }
}

const { pool } = require('./utils/db');
const { startWorker } = require('./exports/worker');

const worker = startWorker();

async function shutdown(signal) {
  console.log(`[worker] ${signal} received — finishing up (in-flight jobs are requeued)`);
  const force = setTimeout(() => process.exit(1), 30000);
  force.unref();
  await worker.stop();
  await pool.end().catch(() => {});
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (err) => { console.error('[worker] unhandled rejection', err); process.exit(1); });
