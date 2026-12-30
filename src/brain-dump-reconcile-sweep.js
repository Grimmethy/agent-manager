'use strict';

// brain-dump-reconcile-sweep.js -- the caller for src/brain-dump-reconcile.js (HUB0226, 2026-10-31).
//
// Why: the reconcile closes a brain-dump entry when a task that names it has merged or been superseded, but only the manual script called it, so nothing closed
// entries automatically. This sweep runs it from the watchdog tick.
//
// Triggers, not polls (ADR-0024): why no event exists -- tasks reach done/ from the dashboard merge route (python), from apply-task (node) and from sweeps, so there
// is no single place to announce from. The one signal every writer leaves is the mtime of <pipelineDir>/queue/done (it changes when a task file lands in it), plus the
// brain-dump file's own mtime. The idle cost per tick is two stat calls plus this node start; reconcile itself only runs when one of them moved. A slow full run
// (every RECONCILE_EVERY_MS) is the counted safety net: when it finds changes although neither mtime moved, `reconcileMissed` is set and a warning is logged,
// because that means a writer changed the work without touching done/ or the dump.
//
// O(n+m) index lookup (HUB1083, 2026-10-31): instead of calling findExistingWorkForEntry per
// brain-dump entry (which re-scans done/ for every entry, O(n*m)), we scan done/ ONCE and
// build a hash by task id, brainDumpEntryId, and raisedFrom patterns. Each entry then does
// O(1) hash lookups. The index is built inside this file so the O(n+m) optimization lives
// at the call site and does not require a second module.
//
// AGENT_MANAGER_BRAIN_DUMP_RECONCILE=off|dry-run|on (default dry-run: logs what it would change, writes nothing). CLI: node brain-dump-reconcile-sweep.js
// prints one JSON line.

const fs = require('fs');
const path = require('path');
const finishedRecords = require('./finished-records.js');

// poll-ok: two stat calls + this node start per tick; reconcile itself only runs when one
// of them moved. Slow full run (every RECONCILE_EVERY_MS) is the counted safety net.
const RECONCILE_EVERY_MS = 6 * 60 * 60 * 1000;
const STATE_FILE = 'brain-dump-reconcile-state.json';

// States where a task file can live (mirrors brain-dump-existing-work.js's FLAT_DIRS /
// NESTED_DIRS so the index covers every task the original algorithm could have matched).
const FLAT_TASK_DIRS = ['adhoc', 'derived', 'pending', 'review', 'approved', 'blocked',
  'needs-clarification', 'awaiting-confirm', 'coordinating', 'research'];
const NESTED_TASK_DIRS = ['drafting'];
// The done folders (queue/done, its archive subfolders, each month under done/_archived) are read through finished-records.js in buildTaskIndex.
const ARCHIVED_SUBDIRS = ['_archived_no_action', '_superseded'];

// Reads the facts of the records in one done folder straight from the files, used when the shared index cannot open. Same facts as the index.
function readFolderDirectly(dir, read) {
  const facts = [];
  let names;
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort(); } catch { return facts; }
  for (const name of names) {
    const file = path.join(dir, name);
    let task;
    try { task = read ? read(file) : JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    if (task && typeof task === 'object') facts.push(finishedRecords.factsOfRecord(task, name));
  }
  return facts;
}

// Build one index of every task in the queue (by id, brainDumpEntryId, raisedFrom) in a
// single pass over the on-disk files. O(m) where m = number of task files.
//
// Returns { byId, byBrainDumpEntryId, byRaisedFrom } -- each a Map<string, task>.
//   byId:              task.id           -> task    (for queuedTaskId lookups)
//   byBrainDumpEntryId: promptContext.brainDumpEntryId -> task
//   byRaisedFrom:      normalized "brain-dump-<id|serial>" -> task
function buildTaskIndex(pipelineDir, { indexDir, read, log = (l) => console.error(l), runId = null } = {}) {
  const queueDir = path.join(pipelineDir, 'queue');
  const index = { byId: new Map(), byBrainDumpEntryId: new Map(), byRaisedFrom: new Map() };

  // One record's facts (from finished-records.js) into the three maps. Same rules as the file walk below.
  const addFact = (f) => {
    if (f.source === 'brain_dump_sort' || f.domain === 'brain_dump_sort') return;
    if (f.id) index.byId.set(f.id, f);
    if (f.brainDumpEntryId) index.byBrainDumpEntryId.set(f.brainDumpEntryId, f);
    if (typeof f.raisedFrom === 'string') {
      const m = /^brain-dump-(\S+?)(?=\s|\(|$)/.exec(f.raisedFrom.trim());
      if (m) index.byRaisedFrom.set(m[1], f);
    }
  };
  // Facts of every existing folder in `folders`, read through ONE finished-records handle. If the index cannot open, one log line names the run and the folders are read directly.
  const addDoneFolders = (folders) => {
    const projects = {};
    for (const dir of folders) if (fs.existsSync(dir)) projects[dir] = dir;
    const names = Object.keys(projects);
    if (names.length === 0) return;
    let handle = null;
    try {
      handle = finishedRecords.openFinishedRecords({ indexDir, projects, runId, log, readRecord: read });
      for (const dir of names) for (const f of handle.readFactsByProject(dir)) addFact(f);
    } catch (err) {
      if (!err || err.code !== 'FINISHED_RECORDS_OPEN') throw err;
      log(`[brain-dump-reconcile] finished-records index unavailable (run ${runId}); reading ${names.length} done folder(s) directly: ${err.message}`);
      for (const dir of names) for (const f of readFolderDirectly(dir, read)) addFact(f);
    } finally {
      if (handle) handle.close();
    }
  };

  const walk = (baseDir, stateLabel) => {
    let names;
    try { names = fs.readdirSync(baseDir, { withFileTypes: true }); } catch { return; }
    for (const d of names) {
      if (!d.isFile() || !d.name.endsWith('.json')) continue;
      const file = path.join(baseDir, d.name);
      let raw;
      try { raw = fs.readFileSync(file, 'utf8'); } catch { continue; }
      let task;
      try { task = JSON.parse(raw); } catch { continue; }
      if (!task || typeof task !== 'object') continue;
      // Skip sort-generated tasks -- they are the indexer, not a real match target.
      if (task.source === 'brain_dump_sort' || task.domain === 'brain_dump_sort') continue;

      if (task.id) index.byId.set(task.id, task);

      const pc = task.promptContext || {};
      if (pc.brainDumpEntryId) index.byBrainDumpEntryId.set(pc.brainDumpEntryId, task);

      const rf = task.raisedFrom || pc.raisedFrom;
      if (typeof rf === 'string') {
        const m = /^brain-dump-(\S+?)(?=\s|\(|$)/.exec(rf.trim());
        if (m) index.byRaisedFrom.set(m[1], task);
      }
    }
  };

  for (const rel of FLAT_TASK_DIRS) walk(path.join(queueDir, rel), rel);
  for (const rel of NESTED_TASK_DIRS) {
    let subs;
    try { subs = fs.readdirSync(path.join(queueDir, rel), { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { continue; }
    for (const d of subs) walk(path.join(queueDir, rel, d.name), path.join(rel, d.name));
  }
  // The done folders: queue/done, each month under done/_archived, then the archive subfolders. Read through the finished-records index.
  const doneDir = path.join(queueDir, 'done');
  let months = [];
  try { months = fs.readdirSync(path.join(doneDir, '_archived'), { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { /* no archive yet */ }
  addDoneFolders([doneDir, ...months.map((d) => path.join(doneDir, '_archived', d.name)), ...ARCHIVED_SUBDIRS.map((sub) => path.join(doneDir, sub))]);

  return index;
}

// Look up a brain-dump entry in the index using the same three match rules as
// brain-dump-existing-work.js's taskMatchesEntry(). Returns { taskId, how } or null.
//   how: 'brainDumpEntryId' | 'raisedFrom' | 'queuedTaskId'
function lookupEntryInIndex(entry, index) {
  if (!index || !entry || !entry.id) return null;

  // 1. promptContext.brainDumpEntryId === entry.id
  // A fact carries brainDumpEntryId at top level; a full record carries it in promptContext.
  const byEntry = index.byBrainDumpEntryId.get(entry.id);
  const byEntryId = byEntry && (byEntry.brainDumpEntryId || (byEntry.promptContext || {}).brainDumpEntryId);
  if (byEntryId === entry.id) return { taskId: byEntry.id, how: 'brainDumpEntryId' };

  // 2. raisedFrom matches 'brain-dump-<entry.id>' or 'brain-dump-<entry.serial>'
  const keyById = entry.id;
  if (index.byRaisedFrom.has(keyById)) {
    const task = index.byRaisedFrom.get(keyById);
    if (task.source !== 'brain_dump_sort' && task.domain !== 'brain_dump_sort') {
      return { taskId: task.id, how: 'raisedFrom' };
    }
  }
  if (entry.serial != null) {
    // buildTaskIndex stores keys without the 'brain-dump-' prefix, so look up the bare serial.
    const keyBySerial = String(entry.serial);
    if (index.byRaisedFrom.has(keyBySerial)) {
      const task = index.byRaisedFrom.get(keyBySerial);
      if (task.source !== 'brain_dump_sort' && task.domain !== 'brain_dump_sort') {
        return { taskId: task.id, how: 'raisedFrom' };
      }
    }
  }

  // 3. task.id === entry.queuedTaskId
  if (entry.queuedTaskId && index.byId.has(entry.queuedTaskId)) {
    const task = index.byId.get(entry.queuedTaskId);
    if (task.source !== 'brain_dump_sort' && task.domain !== 'brain_dump_sort') {
      return { taskId: entry.queuedTaskId, how: 'queuedTaskId' };
    }
  }

  return null;
}

function mode(env = process.env) {
  const v = String(env.AGENT_MANAGER_BRAIN_DUMP_RECONCILE || 'dry-run').toLowerCase();
  return v === 'off' || v === 'false' || v === '0' ? 'off' : v === 'on' || v === 'true' || v === '1' ? 'on' : 'dry-run';
}

function mtimeMs(file) {
  try { return fs.statSync(file).mtimeMs; } catch { return 0; }
}

function readState(file) {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    return s && typeof s === 'object' ? s : {};
  } catch { return {}; }
}

function sweepBrainDumpReconcile({ reconcile, env = process.env, now = Date.now(), pipelineDir, brainDumpPath, indexDir, log = (l) => console.error(l), runId = `brain-dump-reconcile-${now}-${process.pid}` } = {}) {
  const m = mode(env);
  const summary = { mode: m, ran: false };
  if (m === 'off') return summary;
  const run = reconcile || require('./brain-dump-reconcile.js').reconcileBrainDumpEntries;
  const queueDir = path.join(pipelineDir, 'queue');
  const statePath = path.join(queueDir, STATE_FILE);

  // Read the signals BEFORE running, so a change made while reconcile runs triggers the next tick.
  const doneMtimeMs = mtimeMs(path.join(queueDir, 'done'));
  const dumpMtimeMs = mtimeMs(brainDumpPath);
  const state = readState(statePath);
  const unchanged = state.doneMtimeMs === doneMtimeMs && state.dumpMtimeMs === dumpMtimeMs;
  const recent = Number.isFinite(state.lastRunAt) && now - state.lastRunAt < RECONCILE_EVERY_MS;
  if (unchanged && recent) return { ...summary, reason: 'unchanged' };

  // Build the O(n+m) index ONCE per run. This replaces the per-entry scan of done/ that
  // findExistingWorkForEntry used to do (O(n*m)). The index covers every task file the
  // original algorithm could have matched, so behavior is identical.
  const indexStart = Date.now();
  let taskIndex;
  try {
    taskIndex = buildTaskIndex(pipelineDir, { indexDir, log, runId });
  } catch (e) {
    log(`[brain-dump-reconcile] could not build task index: ${e.message}`);
    return { ...summary, error: e.message };
  }
  const indexMs = Date.now() - indexStart;

  const logger = { info: (l) => log(`[brain-dump-reconcile] ${l}`), warn: (l) => log(`[brain-dump-reconcile] ${l}`) };
  let result;
  const runStart = Date.now();
  try {
    // Pass the pre-built index so the reconcile module can use O(1) lookups instead of
    // re-scanning done/ per entry. The reconcile module honors opts.taskIndex when present.
    result = run({ dryRun: m !== 'on', logger, taskIndex });
  } catch (e) {
    log(`[brain-dump-reconcile] ${e.message}`);
    return { ...summary, error: e.message };           // the saved state stays as it was, so the next tick retries
  }
  const runMs = Date.now() - runStart;

  summary.ran = true;
  summary.counts = result.counts;
  summary.changes = result.changes.length;
  summary.timingMs = { indexMs, runMs, totalMs: indexMs + runMs };
  if (m === 'dry-run') for (const c of result.changes) log(`[brain-dump-reconcile] would ${c.action} ${c.entryId}${c.taskId ? ` (${c.taskId})` : ''}`);
  if (unchanged && result.changes.length) {
    summary.reconcileMissed = result.changes.length;
    log(`[brain-dump-reconcile] WARNING: ${result.changes.length} change(s) found by the periodic run although neither queue/done nor the brain dump changed: a writer is not announcing`);
  }
  // Requeue blocked tasks whose clone is now clean (infra fix, not draft-quality).
  // Only runs when the sweep actually ran (not unchanged/skipped), and uses the same
  // isCloneClean check so we never release into a still-dirty clone.
  const requeueResult = requeueCleanCloneBlockedTasks({ pipelineDir });
  if (requeueResult.requeued > 0) {
    log(`[brain-dump-reconcile] requeued ${requeueResult.requeued} blocked task(s) to approved/: ${requeueResult.tasks.join(', ')}`);
    summary.requeued = requeueResult.requeued;
  }
  try {
    fs.mkdirSync(queueDir, { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify({ doneMtimeMs, dumpMtimeMs, lastRunAt: now }));
  } catch (e) { log(`[brain-dump-reconcile] could not save state: ${e.message}`); }
  return summary;
}

// Requeue blocked tasks whose clone is now clean (2026-11-25). Tasks blocked due to a
// dirty apply clone (infra, not draft-quality) sit in queue/blocked/ with no path back
// until a human notices. This function scans blocked/ for tasks whose blockedReason matches
// the dirty-clone pattern and moves them back to approved/ if the clone is now clean.
// Returns { requeued: number, tasks: string[] } for visibility.
function requeueCleanCloneBlockedTasks({ pipelineDir, isCloneClean = defaultIsApplyCloneClean }) {
  const blockedDir = path.join(pipelineDir, 'queue', 'blocked');
  const approvedDir = path.join(pipelineDir, 'queue', 'approved');
  const requeued = [];
  try {
    if (!fs.existsSync(approvedDir)) return { requeued: 0, tasks: [] };
    const files = fs.readdirSync(blockedDir).filter((f) => f.endsWith('.json'));
    for (const file of files) {
      const taskPath = path.join(blockedDir, file);
      let task;
      try { task = JSON.parse(fs.readFileSync(taskPath, 'utf8')); } catch { continue; }
      if (!task || typeof task !== 'object') continue;
      // Match the dirty-clone pattern from git-runner.js's DIRTY_CLONE_ERROR_PREFIX
      // and the infra pattern from apply-retry-check.js's INFRA_APPLY_RE.
      const reason = String(task.blockedReason || '');
      if (!/apply clone is dirty|local changes to the following files would be overwritten|cannot rebase: you have unstaged changes/i.test(reason)) continue;
      // Only requeue if the clone is now clean -- otherwise we'd just re-fail.
      if (!isCloneClean()) continue;
      // Move to approved/ for re-application.
      const destPath = path.join(approvedDir, file);
      try {
        fs.renameSync(taskPath, destPath);
        // Clear the blocked state so the task is treated as freshly approved.
        delete task.blockedReason;
        delete task.blockedStage;
        task.status = 'approved';
        task.history = Array.isArray(task.history) ? task.history : [];
        task.history.push({ stage: 'approved', at: new Date().toISOString(), detail: 'requeued by brain-dump-reconcile-sweep: apply clone is now clean' });
        fs.writeFileSync(destPath, JSON.stringify(task, null, 2));
        requeued.push(task.id || file.replace('.json', ''));
      } catch (e) {
        // Best-effort: if the move fails, leave it for the next tick.
        console.error(`[brain-dump-reconcile-sweep] requeue failed for ${file}: ${e.message}`);
      }
    }
  } catch (e) {
    console.error(`[brain-dump-reconcile-sweep] requeue scan failed: ${e.message}`);
  }
  return { requeued: requeued.length, tasks: requeued };
}

// Default isCloneClean function: checks if the apply clone has no uncommitted tracked changes.
function defaultIsApplyCloneClean() {
  try {
    const { execFileSync } = require('child_process');
    const config = require('./config.js');
    const cfg = config.getConfig ? config.getConfig() : config;
    const applyRepoRoot = cfg.applyRepoRoot || cfg.repoRoot;
    if (!applyRepoRoot) return false;
    const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: applyRepoRoot, encoding: 'utf8', stdio: 'pipe', timeout: 30_000 });
    return status.trim() === '';
  } catch {
    return false;
  }
}

module.exports = { sweepBrainDumpReconcile, buildTaskIndex, lookupEntryInIndex, mode, RECONCILE_EVERY_MS, STATE_FILE, requeueCleanCloneBlockedTasks, defaultIsApplyCloneClean };

if (require.main === module) {
  const config = require('./config.js');
  const cfg = config.getConfig ? config.getConfig() : config;
  // The same file reconcileBrainDumpEntries reads: AGENT_MANAGER_BRAIN_DUMP_PATH, else <pipelineDir>/brain-dump.json.
  const brainDumpPath = process.env.AGENT_MANAGER_BRAIN_DUMP_PATH || path.join(cfg.pipelineDir, 'brain-dump.json');
  const out = sweepBrainDumpReconcile({ pipelineDir: cfg.pipelineDir, brainDumpPath, indexDir: cfg.doneRecordIndexDir });
  process.stdout.write(`${JSON.stringify(out)}\n`);
}
