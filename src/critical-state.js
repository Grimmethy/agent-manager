'use strict';

// The CRITICAL state: up to five tasks or features that every lane offers itself before anything else (feature 'critical-state-...', FF-1 and FF-2).
// Owner, 2026-12-01: critical fills the gap premium tasks filled and is a higher priority than premium. Owner design grill, 2026-12-19: at most 5
// critical items, only the owner adds them, and finished items leave.
//
// One list, one file: <AGENT_MANAGER_CRITICAL_STATE_DIR, else the shared instances dir>/critical-state.json = the first item's own keys
// { type: 'task' | 'feature', id, setAt, setBy, project } plus items: [every item, in the order added]. A file without `items` (the old single slot)
// reads as a list of one, and a reader that only knows the old shape sees the first item. It lives next to the feature rank map (not in one
// project's pipeline dir) because the list is global: lanes claim across projects.
//   - at most AGENT_MANAGER_CRITICAL_MAX items (default 5). One more is REFUSED with a reason naming every listed item.
//   - only the owner adds: a set request whose setBy is not 'operator-ui' is written to critical-suggestions.json and not added.
//   - a critical TASK covers that task and, when it was split, the pieces of its hub. A critical FEATURE covers every task whose feature slug is
//     that slug (a hub piece takes its hub's slug: feature-rank.js resolveFeatureSlug).
//   - it is a CLAIM ORDER rule only (compareCritical: critical before premium and before feature rank, in both claim paths). It does not switch a
//     lane on, change a model, or override a lane switch, a lane's allowlist, the cloud pass cap, review, apply or the merge checks.
//   - no timer. A finished item leaves the list on the claim tick that sees it (clearIfTaskFinished): a task once its record in queue/done is
//     merged (or archived with no action), or once the end of its replaced-by chain is finished; a feature once its checklist has no open item and each of its tasks is finished that way.
//
// CLI: node src/critical-state.js status | set-task <task id> [--by who] [--project <name>] | set-feature <slug> [--by who] [--project <name>] | clear [<id>] [--by who]
//      Each prints one JSON object; set exits 3 when refused. status prints { ok, critical, items, suggestions }: items = every listed item in the
//      order added (readCriticalList), critical = items[0] or null (kept so readers of the old single-slot shape keep working), suggestions = the
//      requests recorded but not added because the owner did not make them (readSuggestions).

const fs = require('fs');
const path = require('path');
const { sharedInstancesDir } = require('./instances-dir.js');
const { hubIdForTask } = require('./hub-priority.js');
const { resolveFeatureSlug } = require('./feature-rank.js');
const { assertExplicitSlotDir, logSlotChange } = require('./critical-slot-guard.js');
const { replacedById, resolveChainEnd } = require('./critical-chain.js');

const FILE_NAME = 'critical-state.json';
const AUDIT_FILE = 'critical-claim-audit.log';
const SUGGESTIONS_FILE = 'critical-suggestions.json';
// 2026-12-21: the suggestions file is a JSON list, and sitting in the instances folder every reader that globs instances/*.json for heartbeats met it
// (GET /api/instances answered 500, the Workers tab showed no lanes). It now lives one folder down, where no heartbeat reader looks. The old file is
// still READ (never edited or deleted), see readSuggestions.
const SUGGESTIONS_DIR = 'critical-suggestions';
const OWNER = 'operator-ui'; // the setBy of the owner's own button
// The one exception (owner 2026-12-19: "That can be an exception, it can file critical tasks"): the load-spike trigger, which triages a choked
// system, may mark a TASK critical. Every other caller only suggests.
const LOAD_SPIKE = 'load-spike-trigger';
const DEFAULT_MAX = 5;       // owner design grill 2026-12-19: at most 5 critical items
// The queue folders that hold a task that is not finished yet.
const OPEN_FOLDERS = ['adhoc', 'pending', 'drafting', 'review', 'approved', 'coordinating', 'blocked', 'needs-clarification', 'awaiting-confirm'];
const TYPES = ['task', 'feature'];
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,299}$/;

// ONE slot for the whole machine (2026-12-02, carried by hand; Feature Forge 'Critical state' FF-8): AGENT_MANAGER_CRITICAL_STATE_DIR, when set, is the
// single folder every reader and writer uses, whatever project is active and whatever AGENT_MANAGER_INSTANCES_DIR a lane runs with. Without it the
// slot followed sharedInstancesDir(pipelineDir) -- <pipelineDir>/instances, or the lane's AGENT_MANAGER_INSTANCES_DIR -- so switching the active
// project silently moved the lanes to a different (empty) slot file (2026-12-02: agent-manager/instances vs agent-manager-pipeline-ops-pipeline/
// instances). Unset keeps that old per-project behaviour, which every test relies on; the setting goes in agent-manager.env, read on each call.
const statePath = (pipelineDir) => {
  const shared = String(process.env.AGENT_MANAGER_CRITICAL_STATE_DIR || '').trim();
  return path.join(shared || sharedInstancesDir(pipelineDir || process.cwd()), FILE_NAME);
};

// The registered project root whose queue holds <id>.json (pending, review or adhoc), or null. Run once per slot: at set time, or at read for an old slot
// with no `project` key. Lazy require: pool-projects.js loads its own helpers, so a top-level require here is a cycle risk.
// Hub pieces: a task whose `hubPieceOf` field names the critical id also counts (the critical task was split, the pieces live in the same project).
// Folders where a critical task's file can sit under its own name, checked first with a plain existence test (no record is read).
const FILE_NAME_FOLDERS = ['pending', 'review', 'adhoc', 'approved', 'needs-clarification', 'blocked', 'coordinating', 'awaiting-confirm', 'done'];
// The lane folders under queue/drafting (one per worker lane), or [] when the folder cannot be read.
function draftingLaneFolders(pipelineDir) {
  try {
    return fs.readdirSync(path.join(pipelineDir, 'queue', 'drafting'), { withFileTypes: true })
      .filter((e) => e.isDirectory()).map((e) => path.join('drafting', e.name));
  } catch { return []; }
}

function lookupProject(id) {
  let projects = [];
  try { projects = require('./pool-projects.js').registeredProjects(); } catch { return null; }
  // First pass: a task whose file is named <id>.json, in any queue folder of any project. No record file is read here.
  for (const p of projects) {
    for (const sub of [...FILE_NAME_FOLDERS, ...draftingLaneFolders(p.pipelineDir)]) {
      try {
        if (fs.existsSync(path.join(p.pipelineDir, 'queue', sub, `${id}.json`))) return p.repoRoot;
      } catch { /* skip this dir */ }
    }
  }
  // Second pass (hub pieces): the records of pending, review and adhoc, by id or hubPieceOf, as before.
  for (const p of projects) {
    for (const sub of ['pending', 'review', 'adhoc']) {
      const queueDir = path.join(p.pipelineDir, 'queue', sub);
      try {
        const files = fs.readdirSync(queueDir);
        for (const f of files) {
          if (!f.endsWith('.json')) continue;
          const task = JSON.parse(fs.readFileSync(path.join(queueDir, f), 'utf8'));
          if (task && typeof task === 'object') {
            if (task.id === id) return p.repoRoot;
            if (task.hubPieceOf === id) return p.repoRoot;
          }
        }
      } catch { /* skip this dir */ }
    }
  }
  return null;
}

// Does this project's queue (pending, review or adhoc) hold the task <id>, or a hub piece of it? Same rule as lookupProject, for one named project.
function queueHolds(pipelineDir, id) {
  for (const sub of ['pending', 'review', 'adhoc']) {
    const queueDir = path.join(pipelineDir, 'queue', sub);
    let files = [];
    try { files = fs.readdirSync(queueDir); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      try {
        const task = JSON.parse(fs.readFileSync(path.join(queueDir, f), 'utf8'));
        if (task && typeof task === 'object' && (task.id === id || task.hubPieceOf === id)) return true;
      } catch { /* skip this file */ }
    }
  }
  return false;
}

// One line in the slot folder's critical-claim-audit.log when a name was given and that project did not hold the id. Best-effort: a failed append
// is reported on stderr and never blocks the set.
function recordNamedMiss(pipelineDir, requested, found, id, setBy) {
  const line = `requested=${requested} found=${found || 'not found'} id=${id} by=${setBy || 'none'}\n`;
  try {
    const file = path.join(path.dirname(statePath(pipelineDir)), AUDIT_FILE);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, line);
  } catch (err) {
    process.stderr.write(`critical: could not write ${AUDIT_FILE}: ${err.message}\n`);
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value)}\n`);
  fs.renameSync(tmp, file);
}

const isItem = (s) => !!s && TYPES.includes(s.type) && typeof s.id === 'string' && ID_RE.test(s.id);
const sameItem = (a, b) => a.type === b.type && a.id === b.id;

function toItem(s) {
  const item = { type: s.type, id: s.id, setAt: s.setAt || null, setBy: s.setBy || null };
  if (s.project !== undefined) item.project = s.project;   // keep null (a resolved "not found") or a string; drop undefined (never looked up)
  return item;
}

function criticalMax() {
  const n = Number(process.env.AGENT_MANAGER_CRITICAL_MAX);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX;
}

// The list lock: an exclusive create of <state file>.lock. The HTTP server's add or clear and a lane's claim tick each read and rewrite the whole file, so
// without it one write can overwrite the other. It is held for one read and one write only. A lock older than LOCK_STALE_MS was left by a crashed holder.
const LOCK_STALE_MS = 5000;
function acquireListLock(pipelineDir) {
  const lock = `${statePath(pipelineDir)}.lock`;
  const create = () => {
    const fd = fs.openSync(lock, 'wx');
    try { fs.writeSync(fd, `${process.pid} ${Date.now()}\n`); } finally { fs.closeSync(fd); }
    return lock;
  };
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  try { return create(); } catch (err) {
    if (!err || err.code !== 'EEXIST') throw err;
    let age = 0;
    try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch { return null; }
    if (age < LOCK_STALE_MS) return null;
    try { fs.unlinkSync(lock); return create(); } catch { return null; }
  }
}

// Run fn while holding the list lock. -> { locked: true, value } or { locked: false } when another writer holds it or the lock cannot be made.
function withListLock(pipelineDir, fn) {
  let lock = null;
  try { lock = acquireListLock(pipelineDir); } catch { return { locked: false }; }
  if (!lock) return { locked: false };
  try { return { locked: true, value: fn() }; } finally { try { fs.unlinkSync(lock); } catch { /* already gone */ } }
}

// The stored items as written: no project lookup and no write. Used under the list lock, so a write sees the list as it is now.
function readStoredItems(pipelineDir) {
  try {
    const s = JSON.parse(fs.readFileSync(statePath(pipelineDir), 'utf8'));
    return (Array.isArray(s && s.items) ? s.items : [s]).filter(isItem).map(toItem);
  } catch { return []; }
}

function writeList(items, pipelineDir) {
  const file = statePath(pipelineDir);
  if (!items.length) {
    try { fs.unlinkSync(file); } catch { /* already empty */ }
    return;
  }
  writeJson(file, { ...items[0], items });
}

// -> every critical item [{ type, id, setAt, setBy, project }], in the order added; [] when there is no file, it cannot be read, or nothing in it is valid.
// -> { items, unreadable }: items as readCriticalList; unreadable = null, or 'unreadable' when the file exists but cannot be read or parsed (only a
// missing file is "nothing critical"). criticalTaskIsWorkable reads this so a damaged file is reported, not mistaken for an empty slot.
// opts (tests only): lookup replaces lookupProject; afterScan runs between the project scan and the locked write-back.
function readCriticalState(pipelineDir, opts = {}) {
  let stored;
  try {
    const s = JSON.parse(fs.readFileSync(statePath(pipelineDir), 'utf8'));
    stored = (Array.isArray(s && s.items) ? s.items : [s]).filter(isItem);
  } catch (err) {
    return { items: [], unreadable: err && err.code === 'ENOENT' ? null : 'unreadable' };
  }
  const lookup = opts.lookup || lookupProject;
  const found = new Map();   // task id -> the project found for it, for items with no project key
  const items = stored.map((s) => {
    if (s.project !== undefined || s.type !== 'task') return toItem(s);
    const project = lookup(s.id);   // the slow all-project scan runs here, outside the list lock; one lookup per read, written back only when found
    if (!project) return toItem(s);
    found.set(s.id, project);
    return toItem({ ...s, project });
  });
  if (found.size) {
    if (typeof opts.afterScan === 'function') opts.afterScan();
    // Write back only this fill-in's own change, onto the list as it is now under the lock: an item added during the scan is kept. A busy lock skips it.
    try {
      withListLock(pipelineDir, () => {
        const current = readStoredItems(pipelineDir);
        let changed = false;
        const next = current.map((s) => {
          if (s.type !== 'task' || s.project !== undefined || !found.has(s.id)) return s;
          changed = true;
          return toItem({ ...s, project: found.get(s.id) });
        });
        if (changed) writeList(next, pipelineDir);
      });
    } catch { /* keep the answer for this read */ }
  }
  return { items, unreadable: null };
}

// -> every critical item [{ type, id, setAt, setBy, project }], in the order added; [] when there is no file, it cannot be read, or nothing in it is valid.
function readCriticalList(pipelineDir) {
  return readCriticalState(pipelineDir).items;
}

// -> the first critical item, or null when nothing is critical. For callers that act on one item.
function readCritical(pipelineDir) {
  return readCriticalList(pipelineDir)[0] || null;
}

function describe(state) {
  return `${state.type} ${state.id} (set ${state.setAt || 'at an unknown time'}${state.setBy ? ` by ${state.setBy}` : ''})`;
}

const legacySuggestionsPath = (pipelineDir) => path.join(path.dirname(statePath(pipelineDir)), SUGGESTIONS_FILE);   // before 2026-12-21: next to the heartbeats
const suggestionsPath = (pipelineDir) => path.join(path.dirname(statePath(pipelineDir)), SUGGESTIONS_DIR, SUGGESTIONS_FILE);

function readSuggestionList(file) {
  try {
    const list = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(list) ? list.filter(isItem) : [];
  } catch { return []; }
}

// -> the requests that were not added because the owner did not make them, oldest first. The new file's items, then any item only the old file has
// (a process that still runs the old code may add to it); the next write puts all of them in the new file, so nothing in the old file is lost.
function readSuggestions(pipelineDir) {
  const current = readSuggestionList(suggestionsPath(pipelineDir));
  return [...current, ...readSuggestionList(legacySuggestionsPath(pipelineDir)).filter((o) => !current.some((s) => sameItem(s, o)))];
}

// The label of the registered project whose repo root is `root`, for the audit line, so no full path is written there. Falls back to the root's
// basename when the project has no usable label.
function holderLabel(root) {
  if (!root) return null;
  let projects = [];
  try { projects = require('./pool-projects.js').registeredProjects(); } catch { projects = []; }
  const hit = projects.find((p) => p.repoRoot === root);
  return hit && typeof hit.label === 'string' && hit.label.trim() ? hit.label.trim() : path.basename(root);
}

// Add one item. -> { ok: true, state } or { ok: false, refused: true|false, error }. Setting a listed item again is ok and changes nothing. A request
// that is not the owner's is recorded as a suggestion (suggested: true); an owner's request on a full list is refused and names what is listed.
function setCritical({ type, id, setBy, project }, pipelineDir, now = new Date()) {
  assertExplicitSlotDir(pipelineDir);
  if (!TYPES.includes(type)) return { ok: false, refused: false, error: `critical: type must be task or feature` };
  const clean = String(id || '').trim();
  if (!ID_RE.test(clean)) return { ok: false, refused: false, error: `critical: ${type === 'task' ? 'a task id' : 'a feature slug'} is needed (letters, digits, dots, dashes, underscores)` };
  const list = readCriticalList(pipelineDir);
  const state = { type, id: clean, setAt: now.toISOString(), setBy: setBy ? String(setBy).slice(0, 80) : null };
  const listed = list.find((item) => sameItem(item, state));
  if (listed) return { ok: true, state: listed, unchanged: true };
  // The lookup runs before the owner gate (it only reads). A named project is tried first; the all-project scan is the fallback.
  const named = type === 'task' && typeof project === 'string' && project.trim() ? project.trim() : null;
  let lookup = null;   // { scanned, project }: only for a task that named a project, so every other answer is unchanged
  if (type === 'task') {
    let hit = null;
    if (named) {
      try { hit = require('./pool-projects.js').registeredProjects().find((p) => p.label === named) || null; } catch { hit = null; }
    }
    if (hit && queueHolds(hit.pipelineDir, clean)) {
      state.project = hit.repoRoot;
      lookup = { scanned: false, project: named };
    } else {
      const found = lookupProject(clean);
      if (found) state.project = found;
      if (named) {
        lookup = { scanned: true, project: found || null };
        // The audit records the project LABEL (contract: found=<project>), not the repo root that lookupProject returns.
        const foundLabel = holderLabel(found);
        recordNamedMiss(pipelineDir, named, foundLabel, clean, state.setBy);
      }
    }
  }
  if (state.setBy !== OWNER && !(state.setBy === LOAD_SPIKE && type === 'task')) {
    writeJson(suggestionsPath(pipelineDir), [...readSuggestions(pipelineDir).filter((s) => !sameItem(s, state)), state]);
    return { ok: false, refused: true, suggested: true, error: `refused: only the owner adds critical items. ${type} ${clean} (asked by ${state.setBy || 'an unnamed caller'}) is recorded as a suggestion and was not added.` };
  }
  const max = criticalMax();
  if (list.length >= max) {
    return { ok: false, refused: true, current: list[0], items: list, error: `refused: the critical list is full (${list.length} of ${max}): ${list.map(describe).join('; ')}. Clear one first.` };
  }
  // The add itself runs under the list lock on the list as it is now, so an item added or cleared since the read above is not overwritten. A busy lock is refused.
  const outcome = withListLock(pipelineDir, () => {
    const current = readStoredItems(pipelineDir);
    const listedNow = current.find((item) => sameItem(item, state));
    if (listedNow) return { unchanged: listedNow };
    if (current.length >= max) return { full: current };
    writeList([...current, state], pipelineDir);
    return { added: true, prevId: current[0] ? current[0].id : null };
  });
  if (!outcome.locked) return { ok: false, refused: false, error: 'critical: the critical list is busy (another writer holds its lock); try again' };
  const r = outcome.value;
  if (r.unchanged) return { ok: true, state: r.unchanged, unchanged: true };
  if (r.full) return { ok: false, refused: true, current: r.full[0], items: r.full, error: `refused: the critical list is full (${r.full.length} of ${max}): ${r.full.map(describe).join('; ')}. Clear one first.` };
  // The slot is already changed on disk here; a failed log write throws to the caller on purpose. prevId = the head before, newId = the id this write set.
  logSlotChange(pipelineDir, { pid: process.pid, prevId: r.prevId, newId: state.id, setBy: state.setBy });
  return lookup ? { ok: true, state, ...lookup } : { ok: true, state };
}

// Remove the item with this id. -> { ok: true, cleared: the item removed, or null }. A call with no id is refused and changes nothing: an empty
// selector must never wipe the list (2026-12-21 friction report: a three-item owner list was emptied this way).
function clearCritical(pipelineDir, id, by) {
  assertExplicitSlotDir(pipelineDir);
  if (!id) return { ok: false, refused: true, cleared: null, error: 'refused: clear needs an id; the critical list is not cleared without one.' };
  const outcome = withListLock(pipelineDir, () => {
    const list = readStoredItems(pipelineDir);   // read again under the lock
    const keep = list.filter((item) => item.id !== id);
    const cleared = list.find((item) => !keep.includes(item)) || null;
    if (cleared) writeList(keep, pipelineDir);
    return { cleared, keep };
  });
  if (!outcome.locked) return { ok: false, refused: false, cleared: null, error: 'critical: the critical list is busy (another writer holds its lock); try again' };
  const { cleared, keep } = outcome.value;
  // A clear that removed nothing changes nothing and is not logged. The slot is already changed when this line runs; a failed log throws to the caller.
  if (cleared) logSlotChange(pipelineDir, { pid: process.pid, prevId: cleared.id, newId: keep[0] ? keep[0].id : null, setBy: by || null });
  return { ok: true, cleared };
}

// The open end of a task id's replaced-by chain (critical-chain.js), so a listed item whose work was replaced ranks at the replacement's place. Any id with
// no chain, or whose chain ends finished, loops or is missing, stays the id itself.
function openReplacementId(pipelineDir, id) {
  if (!pipelineDir || typeof id !== 'string') return id;
  if (!replacedById(taskRecordAnywhere(pipelineDir, id))) return id;
  const idOf = new WeakMap();
  const loadRecord = (rid) => {
    const record = taskRecordAnywhere(pipelineDir, rid);
    if (record) idOf.set(record, rid);
    return record;
  };
  const isFinished = (record) => taskFinishState(pipelineDir, idOf.get(record)) === 'done';
  const end = resolveChainEnd(id, loadRecord, isFinished);
  return end.status === 'open' ? end.openId : id;
}

// Is this task covered? `state` = one item or the list; `ctx` = { pipelineDir (the queue the task sits in), cache (hub id -> slug) } for the feature lookup.
function isCritical(task, state, ctx = {}) {
  if (!state || !task || typeof task !== 'object') return false;
  if (Array.isArray(state)) return state.some((item) => isCritical(task, item, ctx));
  if (state.type === 'task') {
    const id = openReplacementId(ctx.pipelineDir, state.id);
    return task.id === id || hubIdForTask(task) === id || task.hubPieceOf === id;
  }
  const slug = ctx.pipelineDir ? resolveFeatureSlug(ctx.pipelineDir, task, ctx.cache) : (typeof task.featureSlug === 'string' ? task.featureSlug.trim() : null);
  return !!slug && slug === state.id;
}

// Sort helper for both claim paths: a critical row goes first; 0 means "no difference, use your own order".
function compareCritical(aCritical, bCritical) {
  return aCritical === bCritical ? 0 : (aCritical ? -1 : 1);
}

// Which listed item covers this task: the index of the first item in `list` that isCritical matches (a task, a hub piece of a listed task, or a task
// of a listed feature), or Infinity when none does. `list` may be one item, the list, or null/empty (-> Infinity).
function criticalRank(task, list, ctx = {}) {
  const items = Array.isArray(list) ? list : (list ? [list] : []);
  for (let i = 0; i < items.length; i++) {
    if (isCritical(task, items[i], ctx)) return i;
  }
  return Infinity;
}

// Sort helper for list ranks: a lower rank goes first (listed item 1's rows, then item 2's, ...), every listed row before an unlisted one.
// 0 when equal, Infinity vs Infinity included (no subtraction, so no NaN).
function compareCriticalRank(aRank, bRank) {
  if (aRank === bRank) return 0;
  return aRank < bRank ? -1 : 1;
}

// Queue folders a critical task can sit in. A copy in one of FREE_FOLDERS is claimable unless something holds it.
const WORK_FOLDERS = ['blocked', 'done', 'approved', 'drafting', 'pending', 'adhoc', 'review'];
const FREE_FOLDERS = ['pending', 'adhoc', 'review'];

// -> the parsed record, null when this folder has no such file, or 'unreadable' when the file exists but cannot be read or is not a JSON object.
function readQueueRecord(pipelineDir, folder, id) {
  let raw;
  try {
    raw = fs.readFileSync(path.join(pipelineDir, 'queue', folder, `${id}.json`), 'utf8');
  } catch (err) {
    return err && err.code === 'ENOENT' ? null : 'unreadable';
  }
  try {
    const record = JSON.parse(raw);
    return record && typeof record === 'object' && !Array.isArray(record) ? record : 'unreadable';
  } catch { return 'unreadable'; }
}

// A record a lane may not take: lent to another node (leasedTo, src/node-affinity.js) or on an active hold of its own (hold, the same test as in
// src/next-claimable-task.js). A claim needs no field here: claiming moves the file to queue/drafting.
const isHeld = (record) => !!(record.leasedTo || (record.hold && record.hold.active === true && record.hold.id === record.id));

const DEPENDENCY_FREE_FOLDERS = ['pending', 'adhoc'];

// Can a lane start on this task, or on something it waits for? -> 'workable' | 'not-workable' | 'unreadable'. A copy in one of `freeFolders` that nothing
// holds is workable when every dependsOn task is merged (task-sources.js isDependencySatisfied); otherwise, as for a blocked task named in the critical
// list, the tasks it waits for are looked at the same way. `seen` ends a circle.
function chainState(pipelineDir, id, { freeFolders, throughBlocked, seen, cache }) {
  if (seen.has(id)) return 'not-workable';
  seen.add(id);
  const copies = [];
  for (const folder of WORK_FOLDERS) {
    const record = readQueueRecord(pipelineDir, folder, id);
    if (record === 'unreadable') return 'unreadable';
    if (record) copies.push({ folder, record });
  }
  if (!copies.length || copies.some((c) => isHeld(c.record))) return 'not-workable';
  const free = copies.every((c) => freeFolders.includes(c.folder));
  if (!free && !(throughBlocked && copies.every((c) => c.folder === 'blocked'))) return 'not-workable';
  const deps = [...new Set(copies.flatMap((c) => (Array.isArray(c.record.dependsOn) ? c.record.dependsOn : [])))].filter((d) => typeof d === 'string');
  // Required here: task-sources.js requires this file at its top.
  const { isDependencySatisfied } = require('./task-sources.js');
  const unmet = deps.filter((dep) => !isDependencySatisfied(pipelineDir, dep, cache));
  if (free && !unmet.length) return 'workable';
  const states = unmet.map((dep) => chainState(pipelineDir, dep, { freeFolders: DEPENDENCY_FREE_FOLDERS, throughBlocked: false, seen, cache }));
  return states.find((s) => s === 'workable') || states.find((s) => s === 'unreadable') || 'not-workable';
}

// Is there work a lane can take for the critical task (slot = { type, id }, or the id string)? -> { workable, reason }, reason 'workable' |
// 'not-workable' | 'unreadable'. The task itself may be in pending, adhoc or review, or blocked behind a task that is free; a damaged record, or a
// damaged critical-state file (it cannot say what is critical), is 'unreadable'.
function criticalTaskIsWorkable(pipelineDir, slot) {
  if (readCriticalState(pipelineDir).unreadable) return { workable: false, reason: 'unreadable' };
  const id = typeof slot === 'string' ? slot : (slot && slot.id);
  if (!id || typeof id !== 'string') return { workable: false, reason: 'not-workable' };
  const reason = chainState(pipelineDir, id, { freeFolders: FREE_FOLDERS, throughBlocked: true, seen: new Set(), cache: new Map() });
  return { workable: reason === 'workable', reason };
}

const isOpen = (pipelineDir, id) => OPEN_FOLDERS.some((folder) => fs.existsSync(path.join(pipelineDir, 'queue', folder, `${id}.json`)));

// 'done' = finished (merged, or closed with nothing to merge), 'open' = not finished, null = this pipeline has no record of it.
function taskFinishState(pipelineDir, id) {
  if (isOpen(pipelineDir, id)) return 'open';
  const done = path.join(pipelineDir, 'queue', 'done');
  const name = `${id}.json`;
  if (fs.existsSync(path.join(done, '_archived_no_action', name))) return 'done';
  let months = [];
  try { months = fs.readdirSync(path.join(done, '_archived')); } catch { /* none archived */ }
  if (![path.join(done, name), ...months.map((m) => path.join(done, '_archived', m, name))].some((file) => fs.existsSync(file))) return null;
  // The merged rule is dependency-release.js's, without its "a stacked piece is finished" case: that work is on a shared branch, not merged.
  const { dependencyState, defaultReleaseSignals } = require('./dependency-release.js');
  const merged = (record) => defaultReleaseSignals({ ...record, stacked: undefined });
  return dependencyState(pipelineDir, id, { releaseSignals: merged }).released ? 'done' : 'open';
}

// The id of an unfinished queue task of this feature (stamped with its slug, or a piece of a hub that is), or null.
function openTaskIdOf(pipelineDir, slug) {
  const cache = new Map();
  for (const folder of OPEN_FOLDERS) {
    const dir = path.join(pipelineDir, 'queue', folder);
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { continue; }
    for (const name of names) {
      let task;
      try { task = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { continue; }
      if (resolveFeatureSlug(pipelineDir, task, cache) === slug) return task.id || name.slice(0, -5);
    }
  }
  return null;
}

// The agent/* branch of a task's most recent 'applied' history event (the rule of branch-conflict-readmit-sweep.js appliedBranch), or null.
function appliedBranchOf(record) {
  const history = Array.isArray(record.history) ? record.history : [];
  for (const ev of [...history].reverse()) {
    if (ev && ev.stage === 'applied' && ev.detail) {
      const first = String(ev.detail).split(/\s/)[0].replace(/^origin\//, '');
      return first.startsWith('agent/') ? first : null;
    }
  }
  return null;
}

// queue/branch-verdicts.json (python/dashboard/branch_verdicts.py): { [branch]: { [sha]: { verdict, source, verifiedAt } } }. True when the newest verdict
// recorded for the record's applied branch, at any head, is 'discard'. A hold, needs-work or missing verdict is not this: free text is never read.
function newestVerdictIsDiscard(pipelineDir, record) {
  const branch = appliedBranchOf(record);
  if (!branch) return false;
  let store;
  try { store = JSON.parse(fs.readFileSync(path.join(pipelineDir, 'queue', 'branch-verdicts.json'), 'utf8')); } catch { return false; }
  const heads = store && typeof store === 'object' && store[branch] && typeof store[branch] === 'object' ? Object.values(store[branch]) : [];
  let newest = null;
  for (const v of heads) {
    if (!v || typeof v !== 'object') continue;
    if (!newest || String(v.verifiedAt || '') > String(newest.verifiedAt || '')) newest = v;
  }
  return !!newest && newest.verdict === 'discard';
}

// A done task that is not merged, whose own build was replaced or discarded: its replaced-by chain ends in finished work, or the newest verdict on its
// branch is discard. A task still in an open folder, or done and waiting for its merge, is not (false).
function buildReplacedOrDiscarded(pipelineDir, id) {
  if (isOpen(pipelineDir, id)) return false;
  const record = taskRecordAnywhere(pipelineDir, id);
  if (!record) return false;
  return replacementChainFinished(pipelineDir, id) || newestVerdictIsDiscard(pipelineDir, record);
}

// Why a feature stays listed: { finished, keptBy }. keptBy is the id of the task that keeps it, or null when nothing names one (no readable checklist,
// or an unticked item). A feature is finished when its Feature Forge checklist has items and none is open, no task its items name is unfinished (a ticked
// item's task whose build was replaced or discarded does not count, see buildReplacedOrDiscarded), and no unfinished queue folder holds another task of it.
function featureKeeper(slug, queuePipelineDir) {
  let projects = [];
  try { projects = require('./pool-projects.js').registeredProjects(); } catch { /* only the claiming pipeline is looked at */ }
  const dir = require('./work-queue-data.js').featuresDir(process.env, projects);
  const stays = { finished: false, keptBy: null };
  if (!dir) return stays;
  let checklist;
  try { checklist = fs.readFileSync(path.join(dir, slug, 'checklist.md'), 'utf8'); } catch { return stays; }
  if (/^- \[ \]/m.test(checklist) || !/^- \[x\]/m.test(checklist)) return stays;
  const pipelines = [...new Set([queuePipelineDir, ...projects.map((p) => p.pipelineDir)].map((p) => path.resolve(p)))];
  const ids = Array.from(checklist.matchAll(/<!-- task: ([A-Za-z0-9._-]+)/g), (m) => m[1]);
  for (const id of ids) {
    if (pipelines.some((p) => taskFinishState(p, id) === 'open' && !buildReplacedOrDiscarded(p, id))) return { finished: false, keptBy: id };
  }
  for (const p of pipelines) {
    const open = openTaskIdOf(p, slug);
    if (open) return { finished: false, keptBy: open };
  }
  return { finished: true, keptBy: null };
}

function featureFinished(slug, queuePipelineDir) {
  return featureKeeper(slug, queuePipelineDir).finished;
}

// A task record in any queue folder or archive month (not only the open ones), or null. Ids that are not plain names are never read.
function taskRecordAnywhere(pipelineDir, id) {
  if (typeof id !== 'string' || !ID_RE.test(id)) return null;
  const done = path.join(pipelineDir, 'queue', 'done');
  const dirs = [...OPEN_FOLDERS.map((f) => path.join(pipelineDir, 'queue', f)), done, path.join(done, '_archived_no_action')];
  try { for (const m of fs.readdirSync(path.join(done, '_archived'))) dirs.push(path.join(done, '_archived', m)); } catch { /* none archived */ }
  for (const dir of dirs) {
    try {
      const record = JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8'));
      if (record && typeof record === 'object' && !Array.isArray(record)) return record;
    } catch { /* not in this folder */ }
  }
  return null;
}

// A listed task whose own record is not finished may have been replaced: follow its replaced-by links (critical-chain.js) and report whether the
// chain ends in a finished record. Missing, looping and open ends are not finished.
function replacementChainFinished(pipelineDir, id) {
  const idOf = new WeakMap();
  const loadRecord = (rid) => {
    const record = taskRecordAnywhere(pipelineDir, rid);
    if (record) idOf.set(record, rid);
    return record;
  };
  // A replacement archived with no action did nothing: the listed work is still open (2026-12-28: an unmerged item left the list this way).
  const noAction = (rid) => fs.existsSync(path.join(pipelineDir, 'queue', 'done', '_archived_no_action', `${rid}.json`));
  const isFinished = (record) => taskFinishState(pipelineDir, idOf.get(record)) === 'done' && !noAction(idOf.get(record));
  return resolveChainEnd(id, loadRecord, isFinished).status === 'finished';
}

// Remove every finished item from the list. A task item is looked up in the queue being claimed from, so a task of another project is removed by that
// project's tick. Called from the claim tick with the item it holds; returns true when THAT item was removed.
function clearIfTaskFinished(state, queuePipelineDir, statePipelineDir) {
  assertExplicitSlotDir(statePipelineDir);
  if (!state || !queuePipelineDir) return false;
  const finished = readCriticalList(statePipelineDir).filter((item) => (item.type === 'task'
    ? (taskFinishState(queuePipelineDir, item.id) === 'done' || replacementChainFinished(queuePipelineDir, item.id))
    : featureFinished(item.id, queuePipelineDir)));
  if (!finished.length) return false;
  // Read again under the lock, just before writing: an item the owner added while the checks ran is kept. A busy lock removes nothing; a later tick sees it again.
  const outcome = withListLock(statePipelineDir, () => {
    const before = readStoredItems(statePipelineDir);
    const after = before.filter((item) => !finished.some((f) => sameItem(f, item)));
    if (after.length !== before.length) writeList(after, statePipelineDir);
    return { before, after };
  });
  if (!outcome.locked) return false;
  const { before, after } = outcome.value;
  // Logged only when an item actually left; the slot is already changed when this line runs, a failed log throws to the caller.
  if (after.length !== before.length) logSlotChange(statePipelineDir, { pid: process.pid, prevId: before[0] ? before[0].id : null, newId: after[0] ? after[0].id : null, setBy: null });
  return finished.some((f) => sameItem(f, state));
}

// One line in critical-claim-audit.log when a lane's claim list is headed by critical work; the same task and lane as the last line is not written
// again. Best-effort: never affects claiming.
function recordCriticalAudit(instancesDir, entry) {
  try {
    const file = path.join(instancesDir, AUDIT_FILE);
    try {
      const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
      const last = JSON.parse(lines[lines.length - 1]);
      if (last.taskId === entry.taskId && last.lane === entry.lane && last.critical === entry.critical) return;
    } catch { /* no log yet */ }
    fs.mkdirSync(instancesDir, { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`);
  } catch { /* best-effort */ }
}

// Display order and position for the list: 1 = the oldest setAt, then each later one. An item with no readable setAt comes last, in file order. Pure:
// returns new objects and changes neither the stored file nor readCriticalList (the claim path keeps the stored order).
function positionCriticalList(items) {
  const time = (item) => { const t = Date.parse(item && item.setAt); return Number.isNaN(t) ? null : t; };
  const indexed = items.map((item, index) => ({ item, index, t: time(item) }));
  indexed.sort((a, b) => {
    if (a.t === null && b.t === null) return a.index - b.index;
    if (a.t === null) return 1;
    if (b.t === null) return -1;
    return (a.t - b.t) || (a.index - b.index);
  });
  return indexed.map((x, i) => ({ ...x.item, position: i + 1 }));
}

function cli(argv, { out = (s) => process.stdout.write(s), pipelineDir, now = () => new Date() } = {}) {
  const [cmd, arg] = argv;
  const byIdx = argv.indexOf('--by');
  const setBy = byIdx >= 0 ? argv[byIdx + 1] : undefined;
  const projIdx = argv.indexOf('--project');
  const project = projIdx >= 0 ? argv[projIdx + 1] : undefined;
  const print = (o) => out(`${JSON.stringify(o)}\n`);
  if (cmd === 'status') {
    // critical = the first item (kept for consumers that only know the single slot), items = the whole list, suggestions = the non-owner requests.
    // items come back in position order (oldest setAt first, each with position 1..N); critical = position 1, or null.
    // keptBy (a feature item only): the id of the task that keeps a feature listed, or null when nothing names one.
    const items = positionCriticalList(readCriticalList(pipelineDir)).map((item) => (item.type === 'feature' && pipelineDir
      ? { ...item, keptBy: featureKeeper(item.id, pipelineDir).keptBy }
      : item));
    print({ ok: true, critical: items[0] || null, items, suggestions: readSuggestions(pipelineDir) });
    return 0;
  }
  if (cmd === 'clear') {
    // Stops before anything is read or written: without a pipeline folder the list cannot be found, and a clear would remove the item and then fail on the log write.
    if (!pipelineDir) {
      print({ ok: false, cleared: null, error: 'clear needs the pipeline folder: set AGENT_MANAGER_PIPELINE_DIR and run clear again. Nothing was cleared.' });
      return 2;
    }
    // cleared = the item removed (or null), remaining = every item still listed after the clear.
    const r = clearCritical(pipelineDir, arg && !arg.startsWith('--') ? arg : undefined, setBy);
    print({ ok: r.ok, cleared: r.cleared, remaining: readCriticalList(pipelineDir) });
    return r.ok ? 0 : 3;
  }
  if (cmd === 'set-task' || cmd === 'set-feature') {
    if (projIdx >= 0 && (!project || project.startsWith('--'))) {
      print({ ok: false, error: '--project needs a registered project name' });
      return 2;
    }
    const r = setCritical({ type: cmd === 'set-task' ? 'task' : 'feature', id: arg, setBy, project }, pipelineDir, now());
    print(r);
    return r.ok ? 0 : (r.refused ? 3 : 2);
  }
  print({ ok: false, error: 'usage: critical-state.js status | set-task <task id> [--by who] [--project <name>] | set-feature <slug> [--by who] [--project <name>] | clear' });
  return 2;
}

module.exports = { readCritical, readCriticalList, readCriticalState, positionCriticalList, criticalTaskIsWorkable, readSuggestions, setCritical, clearCritical, isCritical, compareCritical, criticalRank, compareCriticalRank, clearIfTaskFinished, recordCriticalAudit, cli, FILE_NAME, AUDIT_FILE, _statePath: statePath };

if (require.main === module) process.exit(cli(process.argv.slice(2), { pipelineDir: process.env.AGENT_MANAGER_PIPELINE_DIR || process.env.AGENT_MANAGER_REPO_ROOT }));
