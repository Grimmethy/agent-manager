'use strict';

// Local resume state for a draft that yields (pause or stop) between turns. One JSON file per task under
// ~/.local/state/agent-manager/draft-yield/ (the same state root drain-registry.js uses; no task-store
// folder key exists in the config). Saved turns and diff text may hold private code, so nothing here
// sends them anywhere. Callers pass in the pause and stop readers; this module reads no marker itself.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');

function yieldDir(env = process.env) {
  return path.join((env && env.HOME) || os.homedir(), '.local', 'state', 'agent-manager', 'draft-yield');
}

function safeTaskId(taskId) {
  if (typeof taskId !== 'string' || !/^[A-Za-z0-9._-]+$/.test(taskId)) throw new Error(`invalid task id: ${String(taskId)}`);
  return taskId;
}

// Writes { turns, diffText, baseSha } for the task. Writes to a temp file then renames, so a half-written
// file is never read. A failure is returned as { ok: false, error }, never thrown.
function saveYieldState(taskId, { turns, diffText, baseSha } = {}) {
  try {
    const id = safeTaskId(taskId);
    const dir = yieldDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${id}.json`);
    const tmp = `${file}.${process.pid}.tmp`;
    const body = JSON.stringify({ taskId: id, savedAt: new Date().toISOString(), turns, diffText, baseSha });
    fs.writeFileSync(tmp, body, 'utf8');
    fs.renameSync(tmp, file);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

// Returns the saved state object, or null when there is none or the file cannot be parsed.
function loadYieldState(taskId) {
  try {
    const id = safeTaskId(taskId);
    const parsed = JSON.parse(fs.readFileSync(path.join(yieldDir(), `${id}.json`), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

// Moves the task's state file into an archive subfolder with a timestamp in its name. Never deletes.
// A missing file is a no-op. Returns { ok, error? }.
function archiveYieldState(taskId) {
  try {
    const id = safeTaskId(taskId);
    const dir = yieldDir();
    const file = path.join(dir, `${id}.json`);
    if (!fs.existsSync(file)) return { ok: true, archived: false };
    const archiveDir = path.join(dir, 'archive');
    fs.mkdirSync(archiveDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.renameSync(file, path.join(archiveDir, `${id}-${stamp}.json`));
    return { ok: true, archived: true };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

// True when the saved diff applies cleanly on top of currentMainSha. Uses a temporary index file, so the
// working tree and the real index are never touched: read-tree loads currentMainSha into the temp index,
// then apply --cached --check tests the diff against it. Any error returns false.
function diffAppliesTo(diffText, currentMainSha) {
  if (typeof diffText !== 'string' || !diffText.trim()) return false;
  if (typeof currentMainSha !== 'string' || !/^[0-9a-f]{7,40}$/i.test(currentMainSha)) return false;
  let tmpDir = null;
  try {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-yield-'));
    const env = { ...process.env, GIT_INDEX_FILE: path.join(tmpDir, 'index') };
    const readTree = childProcess.spawnSync('git', ['read-tree', currentMainSha], { env, encoding: 'utf8' });
    if (readTree.status !== 0) return false;
    const check = childProcess.spawnSync('git', ['apply', '--cached', '--check', '-'], { env, input: diffText, encoding: 'utf8' });
    return check.status === 0;
  } catch {
    return false;
  } finally {
    if (tmpDir) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

// Pure: true when either the pause or the stop reader says so. The caller supplies the readers' results.
function shouldYield({ isPaused, isStopped } = {}) {
  return Boolean(isPaused || isStopped);
}

module.exports = { saveYieldState, loadYieldState, archiveYieldState, diffAppliesTo, shouldYield };
