'use strict';
// Applies a needs-clarification helper verdict to one task. Pure in-memory logic plus
// file moves: no timers, no LLM calls. Callers pass the queue dir and the task's current
// file path. Failures return { ok:false, error } and leave the task and disk unchanged.
const fs = require('fs');
const path = require('path');
const { appendHistoryEvent } = require('./task-history.js');
const { hasFreshEscalationSince } = require('./needs-clarification-triage.js');

const RETIRE_STAGE = 'nc-triage-retire';
const DECLINED_STAGE = 'nc-triage-retire-declined';
const FRESH_ESCALATION_REASON = 'fresh-escalation-since-review';
const ARCHIVE_SUBDIR = path.join('done', '_archived_no_action');

function fail(error) { return { ok: false, error }; }

function cloneTask(task) { return JSON.parse(JSON.stringify(task)); }

function hasStage(task, stage) {
  return Array.isArray(task.history) && task.history.some((h) => h && h.stage === stage);
}

// Reason of the most recent decline event, or null. Used to keep repeat sweeps idempotent.
function lastDeclineReason(task) {
  const h = Array.isArray(task.history) ? task.history : [];
  for (let i = h.length - 1; i >= 0; i -= 1) {
    if (h[i] && h[i].stage === DECLINED_STAGE) return h[i].detail === undefined ? null : h[i].detail;
  }
  return null;
}

function writeJsonAtomic(file, obj) {
  const tmp = file + '.tmp-' + process.pid;
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* best effort */ }
    throw err;
  }
}

function applyDecline(task, reason, ctx) {
  const next = cloneTask(task);
  if (lastDeclineReason(next) === reason) return { ok: true, action: 'noop', reason };
  appendHistoryEvent(next, DECLINED_STAGE, reason);
  try {
    writeJsonAtomic(ctx.srcPath, next);
  } catch (err) {
    return fail('write-failed:' + (err.code || err.message));
  }
  task.history = next.history;
  return { ok: true, action: 'declined', reason };
}

function applyRetire(task, ctx, flag, checkedPaths) {
  const archiveDir = path.join(ctx.queueDir, ARCHIVE_SUBDIR);
  const dest = path.join(archiveDir, path.basename(ctx.srcPath));
  if (fs.existsSync(dest)) return fail('archive-destination-exists');
  const next = cloneTask(task);
  const nowIso = new Date().toISOString();
  const reason = String(ctx.reason || 'stale premise: helper verdict retire, no fresh escalation since review').slice(0, 400);
  appendHistoryEvent(next, RETIRE_STAGE, JSON.stringify({ checkedPaths, flag }));
  next.ncTriageDecision = 'retired-stale-premise';
  next.terminalDisposition = 'retired-stale-premise';
  next.manualArchive = { at: nowIso, from: 'needs-clarification', reason };
  try {
    fs.mkdirSync(archiveDir, { recursive: true });
    writeJsonAtomic(dest, next);
  } catch (err) {
    return fail('write-failed:' + (err.code || err.message));
  }
  try {
    fs.unlinkSync(ctx.srcPath);
  } catch (err) {
    try { fs.unlinkSync(dest); } catch { /* best effort rollback */ }
    return fail('move-failed:' + (err.code || err.message));
  }
  task.history = next.history;
  task.ncTriageDecision = next.ncTriageDecision;
  task.terminalDisposition = next.terminalDisposition;
  task.manualArchive = next.manualArchive;
  return { ok: true, action: 'retired', dest };
}

// verdict: 'retire' | 'decline'. ctx: { queueDir, srcPath, checkedPaths, flag?, reason?, declineReason? }.
function applyNcTriageVerdict(task, verdict, ctx) {
  ctx = ctx || {};
  if (!task || typeof task !== 'object') return fail('missing-task');
  if (verdict !== 'retire' && verdict !== 'decline') return fail('unknown-verdict:' + verdict);
  const flag = ctx.flag !== undefined ? ctx.flag : task.stalenessFlag;
  if (!flag || typeof flag !== 'object') return fail('missing-flag');
  if (flag.disposition !== 'retire') return fail('flag-not-retire');
  if (!ctx.srcPath || !ctx.queueDir) return fail('missing-paths');
  const checkedPaths = Array.isArray(ctx.checkedPaths) ? ctx.checkedPaths : [];
  if (hasStage(task, RETIRE_STAGE)) return { ok: true, action: 'noop', reason: 'already-retired' };
  if (verdict === 'retire' && !hasFreshEscalationSince(task)) {
    return applyRetire(task, ctx, flag, checkedPaths);
  }
  // Protected case: a fresh escalation since review downgrades the retire to a recorded decline.
  const reason = verdict === 'retire'
    ? FRESH_ESCALATION_REASON
    : String(ctx.declineReason || 'helper-declined').slice(0, 400);
  return applyDecline(task, reason, ctx);
}

module.exports = { applyNcTriageVerdict, RETIRE_STAGE, DECLINED_STAGE, FRESH_ESCALATION_REASON };
