'use strict';

// Closures ledger: append-only JSONL log of task closures and history events.
//
// Written to `instances/closures.jsonl`, one JSON object per line. Each closure
// entry carries taskId, reason, evidence, timestamp (ISO 8601), and mode (the
// current value of AGENT_MANAGER_CLOSE_EXISTING: 'off' | 'dry-run' | 'on').
// History events appended via appendHistoryEvent() share the same file with a
// `type: 'history'` marker so readers can distinguish them from closure rows.
//
// Mode semantics:
//   off      -- no closures recorded (appendClosure is a no-op)
//   dry-run  -- appendClosure computes the would-close row but does not write
//   on       -- full closure, row is appended to the file
//
// Best-effort: a write failure here must never break the real task operation
// it is auditing. Same contract as src/pipeline-history.js and every other
// audit trail in this codebase.

const fs = require('fs');
const path = require('path');

const FILENAME = 'closures.jsonl';

// Parse AGENT_MANAGER_CLOSE_EXISTING into one of the three allowed modes.
// Defaults to 'off' when unset or unparseable so shutdown paths never throw.
function getMode() {
  const raw = process.env.AGENT_MANAGER_CLOSE_EXISTING;
  if (raw === 'on' || raw === 'dry-run' || raw === 'off') {
    return raw;
  }
  return 'off';
}

function ledgerDir(pipelineDir) {
  return path.join(pipelineDir, 'instances');
}

function ledgerPath(pipelineDir) {
  return path.join(ledgerDir(pipelineDir), FILENAME);
}

// Append a single line to the JSONL file, creating the directory if needed.
// Returns true on success, false on any filesystem error (non-fatal).
function appendLine(pipelineDir, lineObj) {
  try {
    const dir = ledgerDir(pipelineDir);
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(ledgerPath(pipelineDir), `${JSON.stringify(lineObj)}\n`);
    return true;
  } catch {
    return false;
  }
}

// Append a closure row. In 'off' mode the call is a no-op (returns true); in
// 'dry-run' mode the row is constructed but not written (returns true); in
// 'on' mode the row is appended to the file.
//
// Returns true on success or when suppressed by mode; false only on a real
// filesystem error in 'on' mode.
function appendClosure(pipelineDir, { taskId, reason, evidence }) {
  const mode = getMode();
  if (mode === 'off') return true;
  const row = {
    taskId: String(taskId || ''),
    reason: String(reason || ''),
    evidence: String(evidence || ''),
    timestamp: new Date().toISOString(),
    mode,
  };
  if (mode === 'dry-run') return true;
  return appendLine(pipelineDir, row);
}

// Append a history event to the same JSONL file, tagged with type: 'history'
// so readers can distinguish from closure rows. Returns true on success,
// false on any filesystem error (non-fatal).
function appendHistoryEvent(pipelineDir, { taskId, evidence }) {
  const row = {
    type: 'history',
    taskId: String(taskId || ''),
    evidence: String(evidence || ''),
    timestamp: new Date().toISOString(),
  };
  return appendLine(pipelineDir, row);
}

const MODES = ['off', 'dry-run', 'on'];

// Find the last closure row (history rows are skipped) and validate it.
function readLastClosure(pipelineDir) {
  let text;
  try {
    text = fs.readFileSync(ledgerPath(pipelineDir), 'utf8');
  } catch {
    return { error: 'ledger instances/closures.jsonl is missing or unreadable' };
  }
  const lines = text.split('\n').filter((l) => l.trim() !== '');
  for (let i = lines.length - 1; i >= 0; i--) {
    let row;
    try {
      row = JSON.parse(lines[i]);
    } catch {
      return { error: 'last ledger line is not valid JSON' };
    }
    if (row.type === 'history') continue;
    if (row.mode !== undefined && !MODES.includes(row.mode)) {
      return { error: `closure has invalid mode: ${row.mode}` };
    }
    return { row };
  }
  return { error: 'ledger has no closure rows' };
}

// Requeue the task named by the last closure row via the injected requeue route.
async function reopen(pipelineDir, { requeue }) {
  const { row, error } = readLastClosure(pipelineDir);
  if (error) return { ok: false, error };
  if (!row.taskId) return { ok: false, error: 'last closure has no taskId' };
  try {
    await requeue(row.taskId);
    return { ok: true, taskId: row.taskId };
  } catch (e) {
    return { ok: false, error: `requeue failed: ${e && e.message ? e.message : e}` };
  }
}

// CLI handler for `reopen`. The requeue route is injected by the bin (sibling task).
async function runCli(argv, { pipelineDir, requeue, out = console.log, errOut = console.error } = {}) {
  if (argv[0] !== 'reopen') {
    errOut('usage: closures-ledger reopen');
    return 2;
  }
  if (typeof requeue !== 'function') {
    errOut('reopen: no requeue route configured');
    return 2;
  }
  const res = await reopen(pipelineDir, { requeue });
  if (!res.ok) {
    errOut(`reopen: ${res.error}`);
    return 1;
  }
  out(`reopened ${res.taskId}`);
  return 0;
}

module.exports = { getMode, appendClosure, appendHistoryEvent, readLastClosure, reopen, runCli, FILENAME };
