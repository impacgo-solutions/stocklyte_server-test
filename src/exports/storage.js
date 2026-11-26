'use strict';
// Private export file store on the server's local disk (the existing VPS
// storage — no new or paid service). Files live OUTSIDE src/ and any public
// directory, under tenant-scoped paths, and are only ever served through the
// authenticated GET /exports/:id/download endpoint. Job rows store only the
// relative reference, never contents.
//
// For several API/worker HOSTS, point EXPORT_STORAGE_DIR at shared storage
// (NFS / mounted volume) or add an object-storage driver with the same four
// functions (see docs/EXPORTS.md).
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { assertValidSchemaName } = require('../utils/db');

const ROOT = path.resolve(process.env.EXPORT_STORAGE_DIR || path.join(__dirname, '..', '..', 'storage', 'exports'));

// <tenant>/<yyyy-mm>/<job-id>.<ext> — unique per job, never overwritten.
function refFor(job, ext) {
  assertValidSchemaName(job.tenant_schema);
  const d = new Date(job.created_at || Date.now());
  const month = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  return path.posix.join(job.tenant_schema, month, `${job.id}.${ext}`);
}

// Absolute path of a reference; refuses anything escaping the store root.
function absolute(ref) {
  const abs = path.resolve(ROOT, ref);
  if (abs !== ROOT && !abs.startsWith(ROOT + path.sep)) throw new Error('storage: invalid reference');
  return abs;
}

async function prepare(ref) {
  const final = absolute(ref);
  await fsp.mkdir(path.dirname(final), { recursive: true });
  const part = `${final}.part`;
  await fsp.rm(part, { force: true }); // leftover of a previous interrupted attempt
  return { final, part };
}

// Moves the finished .part file into place and verifies it (size + SHA-256)
// BEFORE the job may be marked completed.
async function finalize(ref) {
  const final = absolute(ref);
  const part = `${final}.part`;
  await fsp.rename(part, final);
  const { size } = await fsp.stat(final);
  if (!size) throw new Error('storage: empty export file');
  const sha256 = await new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(final).on('data', (c) => h.update(c)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
  return { size, sha256 };
}

async function remove(ref) {
  if (!ref) return;
  const abs = absolute(ref);
  await fsp.rm(abs, { force: true });
  await fsp.rm(`${abs}.part`, { force: true });
}

async function exists(ref) {
  try { await fsp.access(absolute(ref)); return true; } catch (_) { return false; }
}

function readStream(ref) {
  return fs.createReadStream(absolute(ref));
}

module.exports = { ROOT, refFor, absolute, prepare, finalize, remove, exists, readStream };
