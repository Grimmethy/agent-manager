'use strict';

// Implement-pass stop classification and checkpoint store. Pure helpers: local file I/O only, no model calls, no sockets, no timers.

const fs = require('fs');
const path = require('path');

const CHECKPOINT_SUBDIR = 'checkpoints';
const ARCHIVE_SUBDIR = 'archived';
const CONTEXT_END_CLASSES = ['length', 'length-tool-call-suspected'];

// Check order: design question first, then turn budget, then context exhaustion, otherwise complete.
function classifyImplementStop({ endClass, turnsUsed, maxTurns, designQuestion } = {}) {
  if (designQuestion) return 'design-question';
  if (Number.isFinite(turnsUsed) && Number.isFinite(maxTurns) && turnsUsed >= maxTurns) return 'turn-budget-exhaustion';
  if (CONTEXT_END_CLASSES.includes(endClass)) return 'context-exhaustion';
  return 'complete';
}

function checkpointPath(instancesDir, taskId) {
  if (typeof taskId !== 'string' || !taskId || taskId === '.' || taskId === '..' || path.basename(taskId) !== taskId) {
    throw new Error('invalid taskId');
  }
  return path.join(instancesDir, CHECKPOINT_SUBDIR, `${taskId}.json`);
}

// Atomic: write a temp file next to the target, then rename it over the target. Never throws.
function writeCheckpoint(instancesDir, taskId, { completedEdits, diffText, transcriptSummary } = {}) {
  let tmp = null;
  try {
    const file = checkpointPath(instancesDir, taskId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const record = {
      taskId,
      savedAt: new Date().toISOString(),
      completedEdits: Array.isArray(completedEdits) ? completedEdits : [],
      diffText: typeof diffText === 'string' ? diffText : '',
      transcriptSummary: typeof transcriptSummary === 'string' ? transcriptSummary : '',
    };
    tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`);
    fs.renameSync(tmp, file);
    return { ok: true };
  } catch (err) {
    if (tmp) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* best-effort cleanup */ }
    }
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
}

// Returns the parsed object, or null for a missing, unreadable, corrupt, or non-object file.
function readCheckpoint(instancesDir, taskId) {
  try {
    const parsed = JSON.parse(fs.readFileSync(checkpointPath(instancesDir, taskId), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// Moves the checkpoint into the archived folder. Never deletes and never overwrites an earlier archive.
function archiveCheckpoint(instancesDir, taskId) {
  try {
    const src = checkpointPath(instancesDir, taskId);
    if (!fs.existsSync(src)) return { ok: false, error: 'no checkpoint for this task' };
    const archiveDir = path.join(path.dirname(src), ARCHIVE_SUBDIR);
    fs.mkdirSync(archiveDir, { recursive: true });
    let dest = path.join(archiveDir, `${taskId}.json`);
    for (let n = 1; fs.existsSync(dest); n += 1) dest = path.join(archiveDir, `${taskId}.${n}.json`);
    fs.renameSync(src, dest);
    return { ok: true, path: dest };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
}

// A blank diff is incomplete. A diff with a blank summary is retried so real work is not dropped.
function checkDraftDiff({ summary, diff } = {}) {
  const hasDiff = typeof diff === 'string' && diff.trim() !== '';
  if (!hasDiff) return 'incomplete';
  const hasSummary = typeof summary === 'string' && summary.trim() !== '';
  return hasSummary ? 'submit' : 'retry';
}

module.exports = { classifyImplementStop, checkpointPath, writeCheckpoint, readCheckpoint, archiveCheckpoint, checkDraftDiff };
