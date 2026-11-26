'use strict';
// Daily maintenance for partitioned tenant stock_transactions
// (migrations/proposed/040, docs/PARTITIONING.md):
//   * pre-creates future partitions (stocklyte_ensure_tx_partitions — idempotent)
//   * warns when rows reach the DEFAULT partition or future partitions run low
// Never moves, detaches or deletes data. No-op for plain (unpartitioned)
// tenants and when the 040 functions are not installed.
const cron = require('node-cron');
const { pool } = require('./db');

const LOCK_KEY = 4040040; // one instance per run (pg advisory lock)
const AHEAD = Number(process.env.PARTITION_PERIODS_AHEAD || 2);

async function runPartitionMaintenanceOnce(log = console) {
  const client = await pool.connect();
  try {
    const { rows: [{ locked }] } = await client.query('select pg_try_advisory_lock($1) as locked', [LOCK_KEY]);
    if (!locked) return { skipped: 'another instance holds the lock' };
    try {
      const { rows: tenants } = await client.query('select schema_name from public.companies order by 1');
      let created = 0;
      for (const { schema_name: s } of tenants) {
        const { rows: [r] } = await client.query('select public.stocklyte_ensure_tx_partitions($1, $2) as n', [s, AHEAD]);
        created += r.n;
      }
      const { rows: report } = await client.query('select * from public.stocklyte_tx_partition_report()');
      for (const r of report) {
        if (Number(r.default_rows) > 0) {
          log.warn(`[partitions] ${r.schema_name}: ${r.default_rows} row(s) in DEFAULT partition — run stocklyte_move_default_rows('${r.schema_name}')`);
        }
        if (r.future_partitions < 1) log.warn(`[partitions] ${r.schema_name}: no future partition ready`);
      }
      if (created) log.info(`[partitions] created ${created} future partition(s)`);
      return { created, tables: report.length };
    } finally {
      await client.query('select pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => {});
    }
  } catch (err) {
    if (err.code === '42883') return { skipped: '040 functions not installed' }; // undefined_function
    log.error(`[partitions] maintenance failed: ${err.message}`);
    return { error: err.message };
  } finally {
    client.release();
  }
}

function startPartitionMaintenanceCron(log = console) {
  cron.schedule('15 2 * * *', () => runPartitionMaintenanceOnce(log)); // daily 02:15
  setTimeout(() => runPartitionMaintenanceOnce(log), 30000).unref(); // and shortly after start
}

module.exports = { runPartitionMaintenanceOnce, startPartitionMaintenanceCron };
