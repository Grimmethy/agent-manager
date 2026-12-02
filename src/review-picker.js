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
