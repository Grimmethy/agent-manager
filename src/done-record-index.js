'use strict';

// done-record-index.js -- the facts of the records in one done folder, cached in a small index file on tmpfs.
//
// Why: the watchdog sweeps are short processes, and each one used to parse every record in queue/done and queue/done/_archived_no_action on every run
// (measured 2026-12-27: 3,837 records / 258 MB in done/, 6,978 / 397 MB in the archive). loadDoneFacts returns one small fact object per record and keeps
// an index file per folder in indexDir (default /dev/shm/agent-manager, set in config.js), so a record is parsed again only when its key changed.
// The index is a rebuildable cache: deleting it changes only the speed.
//
// PROJECTION. A fact holds ONLY the short fields listed here, plus one ANSWER per long text (genuineStrong, mergedSha, appliedBranch, rawTextHead).
// Never implementResponse, planResponse, rawText, history texts or diffs. Who reads what (checked by reading each sweep, 2026-12-27):
//   fix-signature-sweep.js            id, title, source, domain, createdAt, terminalDisposition, requeuedForFixes, supersededBy, appliedBranch,
//                                     rawTextHead, hubLabel, priorVerdict (verdict, kind, attempt). The needs-work/discard reasons are not kept.
//   redo-supersede-sweep.js           id, promptContext.redoOf (redoOf), terminalDisposition, mergedAt.
//   branch-conflict-readmit-sweep.js  id, terminalDisposition, hubId, parentHub, stackedBranch, pinnedWorker, humanQueued, premiumPriority, appliedBranch,
//                                     priorVerdict (kind, attempt). The carried reasons of an earlier verdict are read from the record directly.
//   merged-work-sweep.js              id, terminalDisposition, mergedSha. The content check reads the record directly.
//   derived-premise-sweep.js          id, file, source, domain, terminalDisposition, symbol, definedIn, genuineStrong, autoRetired (rule, symbol, definedIn),
//                                     inertTargetReadmitted, derivedFrom, brainDumpEntryId, supersededBy.
//   brain-dump-reconcile-sweep.js     id, source, domain, brainDumpEntryId, raisedFrom (its done/ index is built from these facts).
// A sweep that needs a field not listed here reads that one record directly; it does not widen the projection.
// INDEX_VERSION is raised whenever this projection changes: an index of another version is rebuilt silently.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const INDEX_VERSION = 2;
const MERGED_SHA_RE = /@\s*([0-9a-f]{6,40})\b/;
const str = (v) => (typeof v === 'string' ? v : null);

// The agent/* branch of the latest `applied` event (first word of its detail), or null.
function appliedBranchOf(task) {
  const h = Array.isArray(task.history) ? task.history : [];
  for (let i = h.length - 1; i >= 0; i -= 1) {
    const ev = h[i];
    if (ev && ev.stage === 'applied' && ev.detail) {
      const first = String(ev.detail).split(/\s/)[0];
      if (first.startsWith('agent/')) return first;
    }
  }
  return null;
}

// The commit SHA named by the latest `merged` event's detail, or null.
function mergedShaOf(task) {
  const h = Array.isArray(task.history) ? task.history : [];
  for (let i = h.length - 1; i >= 0; i -= 1) {
    const ev = h[i];
    if (ev && ev.stage === 'merged' && typeof ev.detail === 'string') {
      const m = MERGED_SHA_RE.exec(ev.detail);
      if (m) return m[1];
    }
  }
  return null;
}

// The fact object for one parsed record. `file` is the file name (with .json), the key the sweeps use to find the record again.
function factsOf(task, file) {
  const pc = task.promptContext && typeof task.promptContext === 'object' ? task.promptContext : {};
  const resp = String(task.implementResponse || '');
  const pv = pc.priorVerdict && typeof pc.priorVerdict === 'object' ? pc.priorVerdict : null;
  const ar = task.autoRetired && typeof task.autoRetired === 'object' ? task.autoRetired : null;
  const sup = task.supersededBy && typeof task.supersededBy === 'object' ? { state: str(task.supersededBy.state) } : null;
  const df = pc.derivedFrom && typeof pc.derivedFrom === 'object' ? { taskId: str(pc.derivedFrom.taskId), source: str(pc.derivedFrom.source) } : null;
  const attempt = Number(pv && pv.attempt);
  return {
    file,
    id: str(task.id), title: str(task.title), source: str(task.source), domain: str(task.domain), createdAt: str(task.createdAt),
    terminalDisposition: str(task.terminalDisposition), mergedAt: str(task.mergedAt),
    hubId: str(task.hubId), hubLabel: str(task.hubLabel) || str(pc.hubLabel), parentHub: str(task.parentHub),
    stackedBranch: str(task.stacked && task.stacked.branch),
    pinnedWorker: !!task.pinnedWorker, humanQueued: !!task.humanQueued, premiumPriority: !!task.premiumPriority,
    inertTargetReadmitted: !!task.inertTargetReadmitted,
    requeuedForFixes: Array.isArray(task.requeuedForFixes) ? task.requeuedForFixes.filter((x) => typeof x === 'string') : [],
    supersededBy: sup,
    appliedBranch: appliedBranchOf(task), mergedSha: mergedShaOf(task),
    rawTextHead: str(pc.rawText) ? pc.rawText.slice(0, 80) : null,
    brainDumpEntryId: str(pc.brainDumpEntryId), raisedFrom: str(task.raisedFrom) || str(pc.raisedFrom), redoOf: str(pc.redoOf),
    symbol: str(pc.symbol), definedIn: str(pc.definedIn),
    derivedFrom: df,
    priorVerdict: pv ? { verdict: str(pv.verdict), kind: str(pv.kind), attempt: Number.isFinite(attempt) ? attempt : null } : null,
    autoRetired: ar ? { rule: str(ar.rule), symbol: str(ar.symbol), definedIn: str(ar.definedIn) } : null,
    // The answer to the dead-code triage question: the implement response carries a vetted AC section with a Strong verdict.
    genuineStrong: /^\s*###\s*AC-\d+\b/m.test(resp) && /^\s*Strength:\s*Strong\b/mi.test(resp),
  };
}

function defaultRead(filePath, fsImpl = fs) {
  try { return JSON.parse(fsImpl.readFileSync(filePath, 'utf8')); } catch { return null; }
}

// One index file per done folder: a hash of the folder's absolute path inside indexDir.
function indexFileFor(indexDir, doneDir) {
  const hash = crypto.createHash('sha1').update(path.resolve(doneDir)).digest('hex').slice(0, 20);
  return path.join(indexDir, `done-${hash}.json`);
}

const sameKey = (a, b) => !!a && a.path === b.path && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;

// The entries of an index file, or null when there is none, it is another version, or it is unreadable (then one log line says why).
function readIndex(indexPath, log) {
  let raw;
  try { raw = fs.readFileSync(indexPath, 'utf8'); } catch (e) {
    if (e.code !== 'ENOENT') log(`done-record-index: cannot read ${indexPath} (${e.code || e.message}); reading the records directly`);
    return null;
  }
  let data;
  try { data = JSON.parse(raw); } catch { log(`done-record-index: ${indexPath} is corrupt (not JSON); reading the records directly`); return null; }
  if (!data || typeof data !== 'object' || !data.entries || typeof data.entries !== 'object') {
    log(`done-record-index: ${indexPath} has an unexpected shape; reading the records directly`);
    return null;
  }
  return data.version === INDEX_VERSION ? data.entries : null;
}

// Written to a temp file and renamed over the index, so a reader never sees half a file. A failed write is logged and changes nothing else.
function writeIndex(indexPath, body, log) {
  const tmp = `${indexPath}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(indexPath), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(body), { mode: 0o600 });
    fs.renameSync(tmp, indexPath);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* nothing to clean */ }
    log(`done-record-index: cannot write ${indexPath} (${e.code || e.message}); the next run reads the records directly`);
  }
}

// The facts of every record in doneDir (file names sorted). A record is parsed only when it is new or its path, size, mtime or ctime changed;
// an entry whose file is gone is dropped. indexDir '' or null: no index at all (every record is read, nothing is logged).
// `read(path)` returns the parsed record or null; the default reads the file. `log(line)` takes the one-line reason when the index is unusable.
function loadDoneFacts(doneDir, { indexDir = null, read = null, log = (line) => console.error(line), fs: fsImpl = fs } = {}) {
  const readRecord = read || ((p) => defaultRead(p, fsImpl));
  let names;
  try { names = fsImpl.readdirSync(doneDir).filter((n) => n.endsWith('.json')).sort(); } catch { return []; }
  const indexPath = indexDir ? indexFileFor(indexDir, doneDir) : null;
  const previous = indexPath ? readIndex(indexPath, log) : null;
  const entries = {};
  const facts = [];
  let changed = !previous;
  for (const name of names) {
    const filePath = path.join(doneDir, name);
    let st;
    try { st = fsImpl.statSync(filePath); } catch { continue; }
    const key = { path: filePath, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs };
    const prev = previous && previous[name];
    if (prev && sameKey(prev.key, key) && prev.facts) { entries[name] = prev; facts.push(prev.facts); continue; }
    changed = true;
    const task = readRecord(filePath);
    if (!task || typeof task !== 'object') continue;
    const f = factsOf(task, name);
    entries[name] = { key, facts: f };
    facts.push(f);
  }
  if (previous && Object.keys(previous).length !== Object.keys(entries).length) changed = true;
  if (indexPath && changed) writeIndex(indexPath, { version: INDEX_VERSION, doneDir: path.resolve(doneDir), entries }, log);
  return facts;
}

module.exports = { loadDoneFacts, factsOf, indexFileFor, INDEX_VERSION };
