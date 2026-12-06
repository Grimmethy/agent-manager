'use strict';

// Hub-done refresh (event-driven, no timer): called by scripts/apply-task.sh right after a task file lands in queue/done/.
// When that task is a piece of a hub, its owning hub record's subTasks[].status is updated at once, so
// hubHasUnmergedEarlierSibling (hub-priority.js) stops reading a stale 'in-progress' and the next piece is claimable
// without waiting for a coordinator sweep. Touches only the one hub file that owns the piece.

const fs = require('fs');
const path = require('path');
const { hubIdForTask } = require('./hub-priority.js');

// Same mapping as the 'done' branch of classifyChildStatus in the coordinator sweep
// (agent-manager-hub-tasks/src/coordinator-sweep.js): an explicit terminalDisposition wins, a stacked piece reads
// 'pending-merge', a plain one reads 'done'.
function statusForDoneRecord(task) {
  const disp = task.terminalDisposition;
  if (disp && disp !== 'merged') return disp;
  if (task.mergedAt) return 'merged';
  if (task.stacked && task.stacked.branch) return 'pending-merge';
  return 'done';
}

function refreshHubForDoneTask(pipelineDir, doneRecord) {
  if (!doneRecord || typeof doneRecord !== 'object') return { refreshed: false, reason: 'no-record' };
  const hubId = hubIdForTask(doneRecord);
  if (!hubId) return { refreshed: false, reason: 'not-a-hub-piece' };
  const taskId = typeof doneRecord.id === 'string' ? doneRecord.id.trim() : '';
  if (!taskId) return { refreshed: false, reason: 'no-task-id' };
  const hubPath = path.join(pipelineDir, 'queue', 'coordinating', `${hubId}.json`);
  let hub;
  try {
    hub = JSON.parse(fs.readFileSync(hubPath, 'utf8'));
  } catch {
    return { refreshed: false, reason: 'no-live-hub' };
  }
  const subTasks = Array.isArray(hub.subTasks) ? hub.subTasks : [];
  const entry = subTasks.find((s) => s && s.id === taskId);
  if (!entry) return { refreshed: false, reason: 'not-listed' };
  const status = statusForDoneRecord(doneRecord);
  if (entry.status === status) return { refreshed: false, reason: 'already-current' };
  entry.status = status;
  fs.writeFileSync(hubPath, JSON.stringify(hub, null, 2));
  return { refreshed: true, hubId, taskId, status };
}

if (require.main === module) {
  const [pipelineDir, doneFile] = process.argv.slice(2);
  try {
    const rec = JSON.parse(fs.readFileSync(doneFile, 'utf8'));
    const r = refreshHubForDoneTask(pipelineDir, rec);
    if (r.refreshed) console.log(`[hub-done-refresh] ${r.hubId}: ${r.taskId} -> ${r.status}`);
  } catch (e) {
    console.error(`[hub-done-refresh] skipped: ${e.message}`);
  }
  process.exit(0);
}

module.exports = { refreshHubForDoneTask, statusForDoneRecord };
