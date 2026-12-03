'use strict';

// Review picker: orders review items so the critical task and its hub pieces come first, then premium, then the rest; mtime order within each group.
// Pure: no fs, no timers. The caller passes the slot it read from critical-state.json.
// Matching is on the (project, id) key. The slot has no project, so the project comes from the one item whose id equals the slot id.

const { compareCritical } = require('./critical-state.js');

function orderReviewItems(items, criticalSlot) {
  const slotId = criticalSlot && criticalSlot.type === 'task' && typeof criticalSlot.id === 'string' ? criticalSlot.id : null;
  // Anchor projects: every project holding a review item with the slot's id. Ids are unique across projects, so one is expected.
  // Zero means the slot names no review item (baseline order). More than one is ambiguous, so nothing is marked critical.
  const anchorProjects = new Set(slotId ? items.filter((it) => it.id === slotId).map((it) => it.project) : []);
  const hasAnchor = anchorProjects.size === 1;
  const anchorProject = hasAnchor ? [...anchorProjects][0] : undefined;

  const decorated = items.map((item, index) => ({
    item,
    index,
    critical: hasAnchor && item.project === anchorProject && (item.id === slotId || item.hubId === slotId),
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

// CLI (HUB1117 2/2): node src/review-picker.js <reviewDir> <slotPath> <projectLabel>
// Reads the .json files in reviewDir, orders them oldest-first by mtime, then applies orderReviewItems. Prints one TSV line per pick:
// project, file name, id, reason (critical|premium|rest), passed (how many items a critical item moved ahead of).
if (require.main === module) {
  const fs = require('fs');
  const path = require('path');
  const [reviewDir, slotPath, project] = process.argv.slice(2);
  let slot = null;
  try { slot = JSON.parse(fs.readFileSync(slotPath, 'utf8')); } catch { slot = null; }
  let names = [];
  try { names = fs.readdirSync(reviewDir).filter((n) => n.endsWith('.json')); } catch { names = []; }
  const items = [];
  for (const name of names) {
    const full = path.join(reviewDir, name);
    let task;
    try { task = JSON.parse(fs.readFileSync(full, 'utf8')); } catch { continue; }
    items.push({
      project: project || 'home',
      name,
      id: typeof task.id === 'string' && task.id ? task.id : name.replace(/\.json$/, ''),
      hubId: typeof task.hubId === 'string' ? task.hubId : undefined,
      tier: task.premiumPriority === true ? 'premium' : undefined,
      mtime: fs.statSync(full).mtimeMs,
    });
  }
  items.sort((a, b) => (a.mtime - b.mtime) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const ordered = orderReviewItems(items, slot);
  const slotId = slot && slot.type === 'task' && typeof slot.id === 'string' ? slot.id : null;
  const anchors = slotId ? items.filter((it) => it.id === slotId) : [];
  const anchorProject = anchors.length === 1 ? anchors[0].project : undefined;
  ordered.forEach((it, pos) => {
    const critical = anchorProject !== undefined && it.project === anchorProject && (it.id === slotId || it.hubId === slotId);
    const reason = critical ? 'critical' : (it.tier === 'premium' ? 'premium' : 'rest');
    const passed = critical ? Math.max(0, items.indexOf(it) - pos) : 0;
    process.stdout.write([it.project, it.name, it.id, reason, passed].join('\t') + '\n');
  });
}
