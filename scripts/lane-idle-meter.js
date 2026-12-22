'use strict';

// Prints the idle meter (src/lane-idle-meter.js) as a JSON array: per-lane daily rows and one 7-day total row per lane.
// Usage: node scripts/lane-idle-meter.js [--days N]

const { idleMeter } = require('../src/lane-idle-meter.js');

const i = process.argv.indexOf('--days');
const days = i >= 0 ? Number(process.argv[i + 1]) : 7;
if (!Number.isInteger(days) || days < 1) {
  console.error('--days must be a positive integer');
  process.exit(2);
}
console.log(JSON.stringify(idleMeter({ days }), null, 2));
