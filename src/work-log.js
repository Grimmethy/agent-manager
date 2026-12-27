'use strict';

// Per-task work log: the full tool-call transcript of a multi-turn agentic draft tier,
// written to queue/worklogs/<task_id>.json so a human can audit exactly what the model
// read, searched, ran, and edited BEFORE approving/merging its output.
//
// Why a sidecar and not draft-attempt-record.js's own tier record: that record is kept on
// task.draftAttempts inside the task file, forever, for every attempt -- so it deliberately
// keeps only a summary (tool name + arg KEYS + result byte size). summariseToolCalls()
// there strips every arg VALUE ("never their values, which hold file paths / edit bodies /
// shell commands"), which is exactly the information an auditor needs. Bloating the task
// file with full transcripts was the 244KB-task-file failure mode (see task-history.js's
// collapse comment). A sidecar keyed by task id is lazily loaded by the dashboard only
// when a task is opened, capped in size, and kept for as long as the task file itself sits
// in queue/ -- including queue/done/ top-level (2026-09-01, Grimmethy: "I want to be able
// to see the work logs in done tasks"). It is pruned only once done-archive.js rotates the
// task file out of queue/done/ into queue/done/_archived/<YYYY-MM>/ (default 30 days) or a
// human archives it to _archived_no_action/ -- at which point taskIsLive() no longer sees
// it and the next pruneWorkLogs() pass deletes it. That rotation IS the size bound; there
// is no separate retention timer here.
//
// Best-effort throughout: a worklog write or prune must NEVER break or slow a real draft.

const fs = require('fs');
const path = require('path');
const { getConfig } = require('./config.js');

const ARG_VALUE_CAP = 4000;        // per individual arg value (grep queries, edit bodies, bash commands)
const RESULT_PREVIEW_CAP = 2000;   // per tool-call result preview
const FILE_BYTE_CAP = 1_000_000;   // whole-worklog ceiling; older tiers' call bodies are dropped first

// Queue dirs whose tasks keep their worklog. 'adhoc' matters specifically: reject-retry-
// check.js requeues a retryable adhoc draft block to queue/adhoc/ (not pending/), so
// without it here pruneWorkLogs deleted the tier-3 transcript on the very next tick.
// 'done' (top-level only -- taskIsLive's existsSync does not descend into
// done/_archived/<month>/ or done/_archived_no_action/) keeps the transcript visible in
// the dashboard for a merged task until done-archive.js rotates it out; see the header.
const LIVE_QUEUE_DIRS = ['pending', 'adhoc', 'review', 'approved', 'blocked', 'needs-clarification', 'awaiting-confirm', 'done'];

function worklogDir(pipelineDir) {
  return path.join(pipelineDir || getConfig().pipelineDir, 'queue', 'worklogs');
}

function worklogPath(taskId, pipelineDir) {
  return path.join(worklogDir(pipelineDir), `${taskId}.json`);
}

function capString(s, cap) {
  if (typeof s !== 'string') return s;
  return s.length > cap ? `${s.slice(0, cap)}…[+${s.length - cap} more chars]` : s;
}

// One tool-call entry ({ tool, args, result }) -> an auditable-but-bounded shape.
function shapeCall(entry, n) {
  const tool = (entry && entry.tool) || 'unknown';
  const args = {};
  if (entry && entry.args && typeof entry.args === 'object') {
    for (const [k, v] of Object.entries(entry.args)) {
      let s;
      try { s = typeof v === 'string' ? v : JSON.stringify(v); } catch { s = String(v); }
      args[k] = capString(s, ARG_VALUE_CAP);
    }
  }
  const result = entry && entry.result;
  let resultBytes = 0;
  try { resultBytes = JSON.stringify(result == null ? '' : result).length; } catch { resultBytes = -1; }
  const isError = !!(result && typeof result === 'object' && result.error);
  const call = { n, tool, args, resultBytes };
  try {
    const rs = typeof result === 'string' ? result : JSON.stringify(result);
    if (rs) call.resultPreview = capString(rs, RESULT_PREVIEW_CAP);
  } catch { /* unserialisable result -- byte size + error flag still recorded */ }
  if (isError) call.error = true;
  return call;
}

function slimTier(tier) {
  return {
    ...tier,
    truncated: true,
    calls: (tier.calls || []).map((c) => ({ n: c.n, tool: c.tool, resultBytes: c.resultBytes, ...(c.error ? { error: true } : {}) })),
  };
}

// Append one tier's full tool transcript to the task's worklog. No-op when there is no
// tool activity to record. `pipelineDir` is resolved from config when omitted.
function appendTierWorkLog(task, { tier, turnsUsed, toolCallLog, finalMessage } = {}, pipelineDir) {
  try {
    if (!task || !task.id) return;
    if (!Array.isArray(toolCallLog) || toolCallLog.length === 0) return;

    const dir = worklogDir(pipelineDir);
    fs.mkdirSync(dir, { recursive: true });
    const p = worklogPath(task.id, pipelineDir);

    let doc;
    try { doc = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (err) {
      if (err.code !== 'ENOENT') {
        console.warn(`[work-log] failed to read prior worklog for task ${task.id} at ${p}: ${err.message}; starting a fresh document`);
      }
      doc = null;
    }
    if (!doc || typeof doc !== 'object' || !Array.isArray(doc.tiers)) doc = { taskId: task.id, tiers: [] };
    doc.taskId = task.id;
    doc.updatedAt = new Date().toISOString();
    doc.tiers.push({
      tier: tier || 'unknown',
      at: new Date().toISOString(),
      turnsUsed: turnsUsed != null ? turnsUsed : null,
      callCount: toolCallLog.length,
      calls: toolCallLog.map((e, i) => shapeCall(e, i + 1)),
      ...(typeof finalMessage === 'string' && finalMessage.trim()
        ? { finalMessage: capString(finalMessage, ARG_VALUE_CAP) }
        : {}),
    });

    writeWorkLogDoc(p, doc);
  } catch { /* best-effort: never break a draft over a worklog */ }
}

// Write a worklog document atomically: slim older tiers until the file fits FILE_BYTE_CAP, then
// write a temp file and rename it over the target. Throws on failure; callers decide what to do.
function writeWorkLogDoc(p, doc) {
  let out = JSON.stringify(doc, null, 2);
  for (let i = 0; i < doc.tiers.length && out.length > FILE_BYTE_CAP; i += 1) {
    if (!doc.tiers[i].truncated) {
      doc.tiers[i] = slimTier(doc.tiers[i]);
      out = JSON.stringify(doc, null, 2);
    }
  }
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, out);
  fs.renameSync(tmp, p);
}

const SAFE_TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

// Merge a node's work-log tiers into queue/worklogs/<taskId>.json. Each incoming tier is copied
// with nodeId and receivedAt set and appended after the existing tiers. Unlike appendTierWorkLog,
// this reports failures: returns {ok: true} or {ok: false, reason}.
function mergeNodeWorkLog(taskId, workLog, nodeId, receivedAt, pipelineDir) {
  if (typeof taskId !== 'string' || !SAFE_TASK_ID.test(taskId)) return { ok: false, reason: 'bad taskId: must be a non-empty filename-safe string' };
  if (!workLog || typeof workLog !== 'object' || !Array.isArray(workLog.tiers)) return { ok: false, reason: 'malformed workLog: tiers must be an array' };
  if (workLog.tiers.some((t) => !t || typeof t !== 'object' || Array.isArray(t))) return { ok: false, reason: 'malformed workLog: every tier must be an object' };
  if (typeof nodeId !== 'string' || nodeId === '') return { ok: false, reason: 'bad nodeId: must be a non-empty string' };
  if (typeof receivedAt !== 'string' || receivedAt === '') return { ok: false, reason: 'bad receivedAt: must be a non-empty string' };

  const p = worklogPath(taskId, pipelineDir);
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') return { ok: false, reason: `failed to read existing worklog: ${err.message}` };
    doc = null;
  }
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.tiers)) doc = { taskId, tiers: [] };
  doc.taskId = taskId;
  doc.updatedAt = new Date().toISOString();
  for (const t of workLog.tiers) doc.tiers.push({ ...t, nodeId, receivedAt });

  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    writeWorkLogDoc(p, doc);
  } catch (err) {
    return { ok: false, reason: `write failed: ${err.message}` };
  }
  return { ok: true };
}

function readWorkLog(taskId, pipelineDir) {
  try { return JSON.parse(fs.readFileSync(worklogPath(taskId, pipelineDir), 'utf8')); } catch { return null; }
}

function taskIsLive(queueRoot, id) {
  for (const d of LIVE_QUEUE_DIRS) {
    if (fs.existsSync(path.join(queueRoot, d, `${id}.json`))) return true;
  }
  try {
    const draftingRoot = path.join(queueRoot, 'drafting');
    for (const sub of fs.readdirSync(draftingRoot)) {
      if (fs.existsSync(path.join(draftingRoot, sub, `${id}.json`))) return true;
    }
  } catch { /* no drafting/ dir */ }
  return false;
}

// Delete worklogs whose task has left the live queue dirs (rotated out of queue/done/ by
// done-archive.js, human-archived, or gone). Cheap: one readdir + a handful of existsSync
// per orphan. Safe to call every draft.
function pruneWorkLogs(pipelineDir) {
  try {
    const root = pipelineDir || getConfig().pipelineDir;
    const dir = worklogDir(root);
    const queueRoot = path.join(root, 'queue');
    let files;
    try { files = fs.readdirSync(dir); } catch (err) { if (err.code !== 'ENOENT') console.error(`pruneWorkLogs: readdir failed for ${dir} [${err.code}]: ${err.message}`); return { pruned: 0 }; }
    const liveSet = new Set();
    for (const d of LIVE_QUEUE_DIRS) {
      try {
        for (const entry of fs.readdirSync(path.join(queueRoot, d))) {
          if (entry.endsWith('.json')) liveSet.add(entry.slice(0, -5));
        }
      } catch { /* dir may not exist */ }
    }
    try {
      const draftingRoot = path.join(queueRoot, 'drafting');
      for (const sub of fs.readdirSync(draftingRoot)) {
        for (const entry of fs.readdirSync(path.join(draftingRoot, sub))) {
          if (entry.endsWith('.json')) liveSet.add(entry.slice(0, -5));
        }
      }
    } catch { /* no drafting/ dir */ }
    let pruned = 0;
    for (const f of files) {
      if (!f.endsWith('.json') || f.includes('.tmp-')) continue;
      const id = f.slice(0, -5);
      if (!liveSet.has(id)) {
        try { fs.unlinkSync(path.join(dir, f)); pruned += 1; } catch (err) { if (err.code !== 'ENOENT') console.error(`pruneWorkLogs: unlink failed for ${path.join(dir, f)} [${err.code}]: ${err.message}`); }
      }
    }
    return { pruned };
  } catch (err) { console.error(`pruneWorkLogs: unexpected error: ${err.message}`, err.stack); return { pruned: 0 }; }
}

module.exports = { appendTierWorkLog, mergeNodeWorkLog, readWorkLog, pruneWorkLogs, worklogDir, worklogPath };

// CLI: node work-log.js --prune   (used by scripts/apply-task.sh once per tick)
if (require.main === module) {
  if (process.argv[2] === '--prune') {
    const { pruned } = pruneWorkLogs();
    process.stdout.write(JSON.stringify({ pruned }));
  }
}
