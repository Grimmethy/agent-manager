'use strict';

const fs = require('fs');

// Same reasoning as queue-watchdog.ps1's arch_discovery/arch_import stamping (not ported
// here, see reject-retry-check.js's header) -- deep_dive's own coverage tracker: without this, a community whose
// task exhausts its retries stays eligible for nextDeepDiveTask() to re-select FOREVER
// (deep-dive-coverage.json's per-project communities[].lastReviewedAt never gets touched by
// anything on the rejection path otherwise), so the deep_dive rotation starves on one
// permanently-doomed community instead of moving on to the rest.
function stampDeepDiveExhausted(task, deepDiveCoveragePath) {
  if (task.source !== 'deep_dive') return;
  if (!task.promptContext || !task.promptContext.projectSlug || task.promptContext.communityId == null) return;
  if (!deepDiveCoveragePath || !fs.existsSync(deepDiveCoveragePath)) return;
  try {
    const coverage = JSON.parse(fs.readFileSync(deepDiveCoveragePath, 'utf8'));
    const proj = coverage.projects && coverage.projects[task.promptContext.projectSlug];
    if (!proj || !Array.isArray(proj.communities)) return;
    const entry = proj.communities.find((c) => c.id === Number(task.promptContext.communityId));
    if (entry && !entry.lastReviewedAt) {
      entry.lastReviewedAt = new Date().toISOString();
      entry.actionItemCount = -1; // sentinel: exhausted retries, never a real action-item count
      fs.writeFileSync(deepDiveCoveragePath, JSON.stringify(coverage, null, 2));
    }
  } catch (e) {
    // Non-fatal -- same "warn and move on" treatment the reference gives this stamp.
    console.warn('[reject-retry-check] coverage write failed:', e.message);
  }
}

module.exports = { stampDeepDiveExhausted };
