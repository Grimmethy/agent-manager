'use strict';

// One-shot sweep over parked needs-clarification records that were mislabeled as infra-error
// requeues when the real problem was a misdirected task (a missing repo path or branch).
// Pure over the arrays it is given: it mutates matching task objects in place, deletes nothing,
// and leaves persistence to the caller. Each change keeps the old reason in a history event.

const path = require('path');
const { detectMissingTargetReport } = require('./agentic-draft-common.js');
const { checkTaskReferences } = require('./task-reference-check.js');
const { appendHistoryEvent } = require('./task-history.js');

const REQUEUE_PHRASE = 'requeued for a clean retry';
const RECLASSIFIED_EVENT = 'reclassified-misdirected';
const RECLASSIFIED_REASON = 'Misdirected task: the repo path or branch this task names does not exist in its assigned repository. Needs clarification of the correct target; a retry would fail the same way.';

function alreadyReclassified(task) {
  return Array.isArray(task.history) && task.history.some((h) => h && h.stage === RECLASSIFIED_EVENT);
}

// projects.json names each checkout by repoRoot; checkTaskReferences reads checkoutRoot, so map it here.
function projectFor(task, projects) {
  const gen = typeof task.generatedForRepoRoot === 'string' && task.generatedForRepoRoot.trim() ? path.resolve(task.generatedForRepoRoot) : null;
  if (!gen) return null;
  const hit = projects.find((p) => p && typeof p.repoRoot === 'string' && path.resolve(p.repoRoot) === gen);
  if (!hit) return null;
  const checkoutRoot = typeof hit.checkoutRoot === 'string' && hit.checkoutRoot.trim() ? hit.checkoutRoot : hit.repoRoot;
  return { ...hit, checkoutRoot };
}

// The report the requeue stored: the pass summary and its final text.
function storedReport(task) {
  const parts = [];
  if (typeof task.infraErrorNote === 'string') parts.push(task.infraErrorNote);
  if (task.infraErrorDetail && typeof task.infraErrorDetail.finalText === 'string') parts.push(task.infraErrorDetail.finalText);
  return parts.join('\n');
}

function reclassifyParkedMisdirected(tasks, projects) {
  const list = Array.isArray(tasks) ? tasks : [];
  const projs = Array.isArray(projects) ? projects : [];
  const changed = [];
  const skipped = [];
  for (const task of list) {
    if (!task || typeof task !== 'object') continue;
    if (task.blockedStage !== 'needs-clarification' || alreadyReclassified(task)) continue;
    const project = projectFor(task, projs);
    if (!project) { skipped.push(task.id); continue; }
    const reason = typeof task.blockedReason === 'string' ? task.blockedReason : '';
    const byReport = reason.includes(REQUEUE_PHRASE) && !!detectMissingTargetReport(storedReport(task));
    let byRefs = false;
    if (!byReport) {
      const res = checkTaskReferences(task, project);
      // Only a real missing reference counts; a config gap (no checkout, no repo-root match) is not evidence.
      if (res && res.ok === false && res.kind === 'missing' && Array.isArray(res.missing)
        && !res.missing.some((m) => m === 'checkout' || m === 'repo-root')) byRefs = true;
    }
    if (!byReport && !byRefs) continue;
    task.blockedReason = RECLASSIFIED_REASON;
    appendHistoryEvent(task, RECLASSIFIED_EVENT, 'previous blockedReason: ' + reason);
    changed.push(task.id);
  }
  return { changed, skipped };
}

module.exports = { reclassifyParkedMisdirected, RECLASSIFIED_EVENT, RECLASSIFIED_REASON };
