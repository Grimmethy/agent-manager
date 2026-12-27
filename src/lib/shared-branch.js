'use strict';

// shared-branch.js -- which OTHER tasks have work on the same agent/* branch?
//
// 2026-10-08 (TaxHarvest): a hub's children are stacked on ONE branch (record.stacked.branch). Requeueing one of them deleted that whole branch
// (routes/task.py, chat-task-requeue.js: `git push origin --delete <applied branch>`), destroying every unmerged sibling commit on it. HUB0018-01's
// approved StartPage change was lost that way and recorded "abandoned: work lost"; HUB0007-01 got the same record although its work was already on
// main. 2 of the 31 requeue-driven deletions on record were shared-branch deletions. Both requeue paths now ask this module first and KEEP a branch
// that other live work sits on.
//
// A sibling is a task other than `selfId` that was APPLIED to `branch` (an `applied` history event naming it, or the same stacked.branch plus any applied
// event) and is not terminal. Terminal = merged | applied-direct | filed | dismissed | noop | abandoned | superseded | aged-out: such a task has nothing
// on the branch that deleting would destroy. A task still waiting to apply (no applied event) has nothing on the branch yet either.
//
// Never throws: any read failure yields { error } and the callers treat that as "shared" (keep the branch) -- a stale pushed branch is the cheap mistake,
// a deleted shared one is the expensive one.

const fs = require('fs');
const path = require('path');

const TERMINAL = new Set(['merged', 'applied-direct', 'filed', 'dismissed', 'noop', 'abandoned', 'superseded', 'aged-out']);
const SCAN_DIRS = ['done', 'review', 'approved', 'pending', 'adhoc', 'blocked', 'needs-clarification', 'awaiting-confirm', 'drafting'];

const bare = (b) => String(b || '').replace(/^(?:refs\/)?(?:remotes\/)?(?:origin\/)?/, '');

function appliedEvents(task) {
  return (Array.isArray(task && task.history) ? task.history : []).filter((h) => h && h.stage === 'applied');
}

// Does this task have an applied commit on `branch`?
function isAppliedTo(task, branch) {
  const want = bare(branch);
  const evs = appliedEvents(task);
  if (evs.some((e) => bare(String(e.detail || '').split(/\s/)[0]) === want)) return true;
  return !!(task && task.stacked && bare(task.stacked.branch) === want && evs.length > 0);
}

function isLive(task) {
  return !(task && TERMINAL.has(task.terminalDisposition));
}

function listJson(dir) {
  try { return fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return []; }
}

function readJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }

// Build a snapshot of all queue files for caching across multiple calls
// Returns: { [state]: { files: { filename: { content, mtimeMs, size } }, mtime } }
// Archived records still count (142 branches on origin were named only by an archived hub piece on 2026-12-26), but they rarely change: what the index needs from each one is
// kept in ARCHIVE_CACHE by path, time and size, so a run reads only the files that are new or changed. A missing or damaged cache file means every file is read again.
const ARCHIVE_CACHE = 'shared-branch-archive-cache.json';
const ARCHIVE_CACHE_VERSION = 1;

function readArchiveCache(file) {
  try {
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    return c && c.version === ARCHIVE_CACHE_VERSION && c.files && typeof c.files === 'object' ? c.files : {};
  } catch { return {}; }
}

function writeArchiveCache(file, files) {
  const tmp = `${file}.${process.pid}.tmp`;
  try { fs.writeFileSync(tmp, JSON.stringify({ version: ARCHIVE_CACHE_VERSION, files })); fs.renameSync(tmp, file); } catch { try { fs.unlinkSync(tmp); } catch { /* never written */ } }
}

// The branches a live record was applied to, [] for a terminal or never applied one.
function branchesOf(task) {
  if (!task || !task.id || !isLive(task)) return [];
  const evs = appliedEvents(task);
  if (!evs.length) return [];
  const named = evs.map((ev) => bare(String(ev.detail || '').split(/\s/)[0]));
  if (task.stacked && task.stacked.branch) named.push(bare(task.stacked.branch));
  return [...new Set(named.filter(Boolean))];
}

function buildQueueSnapshot(pipelineDir) {
  const snapshot = {};
  const queueDir = path.join(pipelineDir, 'queue');
  const cacheFile = path.join(queueDir, ARCHIVE_CACHE);
  const known = readArchiveCache(cacheFile);
  const next = {};
  const archived = [];
  let changed = false;
  const collectArchive = (dirPath, state) => {
    let entries;
    try { entries = fs.readdirSync(dirPath); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dirPath, entry);
      let stat;
      try { stat = fs.statSync(full); } catch { continue; }
      if (stat.isDirectory()) { collectArchive(full, state); continue; }
      if (!entry.endsWith('.json')) continue;
      const rel = path.relative(queueDir, full);
      const old = known[rel];
      let row;
      if (Array.isArray(old) && old[0] === stat.mtimeMs && old[1] === stat.size) {
        row = old;
      } else {
        let task;
        try { task = JSON.parse(fs.readFileSync(full, 'utf8')); } catch { continue; }   // not kept: read again next time
        const branches = branchesOf(task);
        row = branches.length ? [stat.mtimeMs, stat.size, String(task.id), branches] : [stat.mtimeMs, stat.size];
        changed = true;
      }
      next[rel] = row;
      if (row[3]) archived.push({ id: row[2], state, branches: row[3] });
    }
  };
  for (const state of SCAN_DIRS) {
    const dir = state === 'drafting' ? path.join(pipelineDir, 'queue', 'drafting') : path.join(pipelineDir, 'queue', state);
    const files = {};
    let latestMtime = 0;
    const collectFiles = (dirPath) => {
      try {
        const entries = fs.readdirSync(dirPath);
        for (const entry of entries) {
          const full = path.join(dirPath, entry);
          try {
            const stat = fs.statSync(full);
            if (stat.isDirectory()) {
              // drafting/ keeps live records in subfolders (one per lane); in every other state a subfolder is an archive.
              if (state === 'drafting') collectFiles(full);
              else collectArchive(full, state);
            } else if (entry.endsWith('.json')) {
              try {
                const content = fs.readFileSync(full, 'utf8');
                files[entry] = { content, mtimeMs: stat.mtimeMs, size: stat.size };
                if (stat.mtimeMs > latestMtime) latestMtime = stat.mtimeMs;
              } catch { /* skip unreadable files */ }
            }
          } catch { /* skip stat failures */ }
        }
      } catch { /* skip directory read failures */ }
    };
    collectFiles(dir);
    snapshot[state] = { files, mtime: latestMtime };
  }
  if (changed || Object.keys(known).length !== Object.keys(next).length) writeArchiveCache(cacheFile, next);
  Object.defineProperty(snapshot, 'archived', { value: archived });   // not a state: loops over the states do not see it
  return snapshot;
}

// Build a precomputed sibling index from a snapshot for quick branch lookups
// Returns: { [branch]: Set<{id, state}> }
function buildSiblingIndex(snapshot) {
  const index = {};
  for (const state of SCAN_DIRS) {
    const stateData = snapshot[state];
    if (!stateData || !stateData.files) continue;
    for (const filename of Object.keys(stateData.files)) {
      try {
        const task = JSON.parse(stateData.files[filename].content);
        if (!task || !task.id) continue;
        if (!isLive(task)) continue; // Skip terminal tasks
        const appliedEvs = appliedEvents(task);
        if (appliedEvs.length === 0) continue;
        // Check all branches this task is applied to
        const branches = new Set();
        for (const ev of appliedEvs) {
          const branch = bare(String(ev.detail || '').split(/\s/)[0]);
          if (branch) branches.add(branch);
        }
        if (task && task.stacked && task.stacked.branch) {
          const stackedBranch = bare(task.stacked.branch);
          if (stackedBranch) branches.add(stackedBranch);
        }
        for (const branch of branches) {
          if (!index[branch]) index[branch] = new Set();
          index[branch].add(JSON.stringify({ id: task.id, state }));
        }
      } catch { /* skip parse failures */ }
    }
  }
  // Convert sets to arrays for easier consumption
  for (const { id, state, branches } of snapshot.archived || []) {
    for (const branch of branches) (index[branch] || (index[branch] = new Set())).add(JSON.stringify({ id, state }));
  }
  const result = {};
  for (const branch of Object.keys(index)) {
    result[branch] = [...index[branch]].map((s) => JSON.parse(s));
  }
  return result;
}

// One index per snapshot: building it parses every record, and a sweep asks once per candidate branch.
const INDEX_OF = new WeakMap();
function siblingIndexOf(snapshot) {
  if (!INDEX_OF.has(snapshot)) INDEX_OF.set(snapshot, buildSiblingIndex(snapshot));
  return INDEX_OF.get(snapshot);
}

// -> { siblings: [{ id, state }] } or { siblings: [], error }
function liveSiblingsOnBranch({ pipelineDir, branch, selfId, snapshot }) {
  try {
    if (!pipelineDir || !branch) return { siblings: [], error: 'missing pipelineDir or branch' };
    
    // If snapshot provided, use precomputed index
    if (snapshot) {
      const index = siblingIndexOf(snapshot);
      const siblings = index[branch] || [];
      return { siblings: siblings.filter((s) => s.id !== selfId) };
    }
    
    // Original filesystem scan
    const out = [];
    const seen = new Set();
    for (const state of SCAN_DIRS) {
      const dir = state === 'drafting' ? path.join(pipelineDir, 'queue', 'drafting') : path.join(pipelineDir, 'queue', state);
      const files = state === 'drafting'
        ? listJson(dir).map((f) => path.join(dir, f)).concat(
          (() => { try { return fs.readdirSync(dir).flatMap((w) => listJson(path.join(dir, w)).map((f) => path.join(dir, w, f))); } catch { return []; } })())
        : listJson(dir).map((f) => path.join(dir, f));
      for (const file of files) {
        const task = readJson(file);
        if (!task || !task.id || task.id === selfId || seen.has(task.id)) continue;
        if (isAppliedTo(task, branch) && isLive(task)) { seen.add(task.id); out.push({ id: task.id, state }); }
      }
    }
    return { siblings: out };
  } catch (e) {
    return { siblings: [], error: String(e && e.message || e) };
  }
}

module.exports = { liveSiblingsOnBranch, buildQueueSnapshot, buildSiblingIndex, isAppliedTo, isLive, TERMINAL, SCAN_DIRS, bare };
