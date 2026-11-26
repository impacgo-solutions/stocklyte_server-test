'use strict';
// Compares two API snapshots written by test/queryAudit.js --snapshot.
// Numbers are compared with a relative tolerance of 1e-9 (SQL numeric sums are
// exact; JS float sums differ in the last bits). Arrays listed in UNORDERED are
// compared as multisets (their order was never defined by the endpoint).
//   node test/compareSnapshots.js before.json after.json
const fs = require('fs');
const [a, b] = process.argv.slice(2).map((f) => JSON.parse(fs.readFileSync(f, 'utf8')));
const UNORDERED = [/Reports · by-category/, /Reports · by-location/];
const VOLATILE = new Set(['generated_at', 'timestamp', 'next_cursor', 'prev_cursor']);
const stable = (v) => JSON.stringify(v, (k, x) => (VOLATILE.has(k) ? undefined : x));
function same(x, y, unordered, at, diffs) {
  if (typeof x === 'number' && typeof y === 'number') {
    if (Math.abs(x - y) > 1e-9 * Math.max(1, Math.abs(x), Math.abs(y))) diffs.push(`${at}: ${x} != ${y}`);
    return;
  }
  if (Array.isArray(x) && Array.isArray(y)) {
    if (x.length !== y.length) { diffs.push(`${at}: length ${x.length} != ${y.length}`); return; }
    if (unordered) {
      const key = (v) => stable(v);
      x = [...x].sort((p, q) => key(p).localeCompare(key(q)));
      y = [...y].sort((p, q) => key(p).localeCompare(key(q)));
      // re-sort y by matching keys ignoring numeric noise: fall back to name-ish fields
      const nameOf = (v) => (v && (v.category || v.location || v.id || v.date)) || key(v);
      x.sort((p, q) => String(nameOf(p)).localeCompare(String(nameOf(q))));
      y.sort((p, q) => String(nameOf(p)).localeCompare(String(nameOf(q))));
    }
    x.forEach((v, i) => same(v, y[i], false, `${at}[${i}]`, diffs));
    return;
  }
  if (x && y && typeof x === 'object' && typeof y === 'object') {
    const keys = new Set([...Object.keys(x), ...Object.keys(y)].filter((k) => !VOLATILE.has(k)));
    for (const k of keys) {
      if (!(k in x) || !(k in y)) { diffs.push(`${at}.${k}: missing on one side`); continue; }
      same(x[k], y[k], unordered, `${at}.${k}`, diffs); // flag applies to the endpoint's arrays
    }
    return;
  }
  if (x !== y) diffs.push(`${at}: ${JSON.stringify(x)?.slice(0, 80)} != ${JSON.stringify(y)?.slice(0, 80)}`);
}
let bad = 0;
for (const k of Object.keys(a)) {
  if (!(k in b)) continue;
  const diffs = [];
  same(a[k], b[k], UNORDERED.some((r) => r.test(k)), 'body', diffs);
  if (diffs.length) { bad++; console.log(`✖ ${k}\n   ${diffs.slice(0, 5).join('\n   ')}`); } else console.log(`✔ ${k}`);
}
console.log(bad ? `\n${bad} endpoint(s) differ` : '\nall compared endpoints identical');
process.exit(bad ? 1 : 0);
