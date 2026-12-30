'use strict';

// Review picker: orders review items so the ones the critical list covers come first, then premium, then the rest; mtime order within each group.
// The critical check is isCritical in src/critical-state.js, run per review record against the list read from the file the runner passes.
// orderReviewItems is pure: no fs, no timers. The CLI block does the reads.

const { compareCritical, isCritical } = require('./critical-state.js');

// items: [{ project, id, tier, mtime, critical }]. `critical` is decided by the caller; this only sorts.
function orderReviewItems(items) {
  const decorated = items.map((item, index) => ({
    item,
    index,
    critical: item.critical === true,
    premium: item.tier === 'premium',
  }));
  decorated.sort((a, b) =>
    compareCritical(a.critical, b.critical) ||
    (Number(b.premium) - Number(a.premium)) ||
    (a.item.mtime - b.item.mtime) ||
    (a.index - b.index));
  return decorated.map((d) => d.item);
}

module.exports = { orderReviewItems };

// CLI: node src/review-picker.js <reviewDir> <criticalStatePath> <projectLabel>
// Reads the .json files in reviewDir, orders them oldest-first by mtime, marks each critical with isCritical (pipelineDir = two levels above reviewDir),
// then applies orderReviewItems. Prints one TSV line per pick:
// project, file name, id, reason (critical|premium|rest), passed (how many items a critical item moved ahead of).
if (require.main === module) {
  const fs = require('fs');
  const path = require('path');
  const [reviewDir, criticalPath, project] = process.argv.slice(2);

  // The listed items: the file's `items` array, or the top-level object as one item. A missing or unreadable file is an empty list.
  const readCriticalItems = (file) => {
    let s;
    try { s = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return []; }
    if (!s || typeof s !== 'object') return [];
    const arr = Array.isArray(s.items) ? s.items : [s];
    return arr.filter((x) => x && typeof x === 'object' && typeof x.id === 'string' && x.id);
  };

  const list = readCriticalItems(criticalPath);
  const pipelineDir = path.resolve(reviewDir, '..', '..');
  const cache = new Map();
  let names = [];
  try { names = fs.readdirSync(reviewDir).filter((n) => n.endsWith('.json')); } catch { names = []; }

  const items = [];
  for (const name of names) {
    const full = path.join(reviewDir, name);
    let task;
    let mtime;
    try {
      task = JSON.parse(fs.readFileSync(full, 'utf8'));
      mtime = fs.statSync(full).mtimeMs;
    } catch { continue; }   // a record that cannot be read is skipped
    if (!task || typeof task !== 'object') continue;
    // A failed check on one record makes that record ordinary work; the rest are still ordered.
    let critical = false;
    try { critical = list.length > 0 && isCritical(task, list, { pipelineDir, cache }) === true; } catch { critical = false; }
    items.push({
      project: project || 'home',
      name,
      id: typeof task.id === 'string' && task.id ? task.id : name.replace(/\.json$/, ''),
      tier: task.premiumPriority === true ? 'premium' : undefined,
      mtime,
      critical,
    });
  }
  items.sort((a, b) => (a.mtime - b.mtime) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const ordered = orderReviewItems(items);
  ordered.forEach((it, pos) => {
    const reason = it.critical ? 'critical' : (it.tier === 'premium' ? 'premium' : 'rest');
    const passed = it.critical ? Math.max(0, items.indexOf(it) - pos) : 0;
    process.stdout.write([it.project, it.name, it.id, reason, passed].join('\t') + '\n');
  });
}
