'use strict';
// Duplicate reconcile (step 1 of 5).
// When two live copies of one task id exist across queue state folders, this marks the
// older copy as stale by writing queue/stale/<id>.reason.json. It does NOT move or delete
// either record: the move is deferred until the write-protocol fix lands (human design
// decision, Option 3). Nothing calls this module yet. The no-overwrite guarantee depends
// on placeNoClobber's hard-link path (EEXIST when the reason file already exists).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { QUEUE_STATES } = require('./task-anywhere');
const { placeNoClobber } = require('./queue-owner');
const { appendHistoryEvent: defaultAppendHistoryEvent } = require('./task-history');

function checkId(id) {
  if (typeof id !== 'string' || id === '' || id === '.' ||
      id.includes('/') || id.includes('\\') || id.includes('..')) {
    throw new Error(`queue-reconcile: invalid id ${JSON.stringify(id)}`);
  }
}

// One entry per queue state folder that holds <id>.json, in QUEUE_STATES order.
function copiesOf(pipelineDir, id) {
  const out = [];
  QUEUE_STATES.forEach((state, order) => {
    const p = path.join(pipelineDir, 'queue', state, `${id}.json`);
    let st;
    try {
      st = fs.statSync(p);
    } catch (e) {
      if (e.code === 'ENOENT') return;
      throw e;
    }
    out.push({ state, path: p, mtimeMs: st.mtimeMs, order });
  });
  return out;
}

/**
 * Mark the older of several live copies of <id> as stale.
 * opts.pipelineDir is required. opts.appendHistoryEvent is an optional override for tests.
 * Returns { action: 'none' | 'already-marked' | 'marked' | 'skipped', ... }.
 */
function reconcileDuplicates(id, opts) {
  checkId(id);
  if (!opts || !opts.pipelineDir) {
    throw new Error('queue-reconcile: opts.pipelineDir is required');
  }
  const pipelineDir = opts.pipelineDir;
  const record = opts.appendHistoryEvent || defaultAppendHistoryEvent;

  const copies = copiesOf(pipelineDir, id);
  if (copies.length < 2) return { action: 'none' };

  const staleDir = path.join(pipelineDir, 'queue', 'stale');
  const reasonPath = path.join(staleDir, `${id}.reason.json`);
  if (fs.existsSync(reasonPath)) return { action: 'already-marked', path: reasonPath };

  // Newest copy is kept; ties go to the earlier state in QUEUE_STATES order.
  const sorted = copies.slice().sort((a, b) => (b.mtimeMs - a.mtimeMs) || (a.order - b.order));
  const kept = sorted[0];
  const stale = sorted.slice(1);

  const reason = {
    id,
    folders: copies.map((c) => c.state),
    kept: { state: kept.state, path: kept.path },
    stale: stale.map((c) => ({ state: c.state, path: c.path })),
    at: new Date().toISOString(),
  };

  fs.mkdirSync(staleDir, { recursive: true });
  const tmp = path.join(staleDir, `.${id}.reason.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(reason, null, 2));
  try {
    placeNoClobber(tmp, reasonPath);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    if (e.code === 'EEXIST') return { action: 'skipped', reason: 'marker-exists' };
    throw e;
  }

  // History is recorded on a per-call task object; no persistence hook is assumed here.
  const task = { id, history: [] };
  const entry = record(task, 'stale-marked',
    `kept ${kept.state}; stale ${stale.map((c) => c.state).join(',')}`);
  return { action: 'marked', reasonPath, kept: reason.kept, stale: reason.stale, historyEntry: entry };
}

// Lifecycle rank for choosing which copy to keep. Only pending and review are queue folders in
// QUEUE_STATES; adhoc and drafting are listed as the contract requires but never appear as copy states.
const PROGRESS_RANK = { pending: 0, adhoc: 1, drafting: 2, review: 3 };

// States the lane-aware scan reads: the queue folders plus drafting/<lane>/, so drafting copies take part in planning and the lane-active check.
const SCAN_STATES = [...QUEUE_STATES, 'drafting'];

// Lists one folder. ENOENT is an empty folder; any other failure is reported, never swallowed.
function listFolder(dir, readdir) {
  try {
    return { entries: readdir(dir, { withFileTypes: true }) };
  } catch (e) {
    if (e.code === 'ENOENT') return { entries: [] };
    return { error: e.code || String(e.message) };
  }
}

// Like copiesOf, but also finds queue/<state>/<lane>/<id>.json. Each entry carries lane (null when flat).
// A folder that cannot be listed yields an error entry for every id, because absence cannot be proven.
function copiesOfWithLanes(pipelineDir, id, opts) {
  checkId(id);
  const readdir = (opts && opts.readdir) || fs.readdirSync;
  const out = [];
  SCAN_STATES.forEach((state, order) => {
    const stateDir = path.join(pipelineDir, 'queue', state);
    const probe = (file, lane) => {
      try {
        const st = fs.statSync(file);
        out.push({ state, lane, path: file, mtimeMs: st.mtimeMs, order });
      } catch (e) {
        if (e.code !== 'ENOENT') out.push({ state, lane, path: file, error: e.code || String(e.message), order });
      }
    };
    probe(path.join(stateDir, `${id}.json`), null);
    const listing = listFolder(stateDir, readdir);
    if (listing.error) {
      out.push({ state, lane: null, path: stateDir, error: listing.error, order });
      return;
    }
    for (const d of listing.entries) {
      if (!d.isDirectory()) continue;
      // queue/done/_archived_no_action holds retired copies (retireCopy): archived bytes, not live copies, so the scan skips them.
      if (state === 'done' && d.name === '_archived_no_action') continue;
      const laneDir = path.join(stateDir, d.name);
      const laneListing = listFolder(laneDir, readdir);
      if (laneListing.error) {
        out.push({ state, lane: d.name, path: laneDir, error: laneListing.error, order });
        continue;
      }
      probe(path.join(laneDir, `${id}.json`), d.name);
    }
  });
  return out;
}

// Pure: decides from PROGRESS_RANK only, never from mtime. Returns { kept, stale, ambiguous, reason }.
// kept is null whenever ambiguous is true, and stale is then always empty.
function planRetirements(copies) {
  const list = Array.isArray(copies) ? copies : [];
  if (list.length === 0) return { kept: null, stale: [], ambiguous: false, reason: 'no-copies' };
  if (list.some((c) => 'error' in c)) return { kept: null, stale: [], ambiguous: true, reason: 'read-error' };
  if (list.some((c) => !Object.prototype.hasOwnProperty.call(PROGRESS_RANK, c.state))) {
    return { kept: null, stale: [], ambiguous: true, reason: 'unranked-state' };
  }
  const top = Math.max(...list.map((c) => PROGRESS_RANK[c.state]));
  const tops = list.filter((c) => PROGRESS_RANK[c.state] === top);
  if (tops.length > 1) return { kept: null, stale: [], ambiguous: true, reason: 'rank-tie' };
  const kept = tops[0];
  return { kept, stale: list.filter((c) => c !== kept), ambiguous: false, reason: null };
}

// Read-only: names every id with two or more copies, or with an error entry (ambiguous), plus its
// planRetirements result. It archives nothing and writes nothing. complete is false when any folder could
// not be listed; ids whose only copies sit inside such a folder cannot be named and appear only in unreadable.
function sweepDuplicates(pipelineDir, opts) {
  const readdir = (opts && opts.readdir) || fs.readdirSync;
  const unreadable = [];
  const names = new Set();
  let skippedInvalid = 0;
  const addName = (name) => {
    if (!name.endsWith('.json')) return;
    const id = name.slice(0, -5);
    try {
      checkId(id);
      names.add(id);
    } catch (e) {
      skippedInvalid += 1;
    }
  };
  SCAN_STATES.forEach((state) => {
    const stateDir = path.join(pipelineDir, 'queue', state);
    const listing = listFolder(stateDir, readdir);
    if (listing.error) {
      unreadable.push({ path: stateDir, error: listing.error });
      return;
    }
    for (const d of listing.entries) {
      if (!d.isDirectory()) {
        addName(d.name);
        continue;
      }
      const laneDir = path.join(stateDir, d.name);
      const laneListing = listFolder(laneDir, readdir);
      if (laneListing.error) {
        unreadable.push({ path: laneDir, error: laneListing.error });
        continue;
      }
      for (const f of laneListing.entries) {
        if (!f.isDirectory()) addName(f.name);
      }
    }
  });
  const sorted = Array.from(names).sort();
  const records = [];
  for (const id of sorted) {
    const copies = copiesOfWithLanes(pipelineDir, id, { readdir });
    // One readable copy and no error entry is not a duplicate, whatever folder it sits in.
    if (copies.length < 2 && !copies.some((c) => 'error' in c)) continue;
    const decision = planRetirements(copies);
    records.push({ id, copies, decision });
  }
  return { records, scanned: sorted.length, skippedInvalid, unreadable, complete: unreadable.length === 0 };
}

// ---- retireCopy (step 1 of 3): archive one redundant copy of <id> without losing its bytes ----
const RETIRE_ARCHIVE = path.join('queue', 'done', '_archived_no_action');
const RETIRE_COUNTER = path.join('queue', 'retire-counter.json');
const SKIP = 'copy-retire-skipped';
const DONE = 'copy-retired';

// appendHistoryEvent only mutates an in-memory task and writes nothing unless a persist hook is set, so this counter file is the durable record of every outcome.
// A counter file that exists but cannot be parsed throws: it is never silently reset.
function bumpRetireCounter(pipelineDir, stage) {
  const file = path.join(pipelineDir, RETIRE_COUNTER);
  let prev = null;
  try {
    prev = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const c = prev && typeof prev === 'object'
    ? { retired: Number(prev.retired) || 0, skipped: Number(prev.skipped) || 0 }
    : { retired: 0, skipped: 0 };
  if (stage === DONE) c.retired += 1; else c.skipped += 1;
  c.updatedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(c, null, 2));
  fs.renameSync(tmp, file);
}

// Active = the lane's heartbeat says it is working this id right now (the same test dispatch-claim.js releaseOrphans uses).
// Fail closed: a lane whose heartbeat cannot be read counts as active, so its copy is never retired.
function laneActiveOn(instancesDir, lane, id) {
  if (!lane) return false;
  try {
    const inst = JSON.parse(fs.readFileSync(path.join(instancesDir, `${lane}.json`), 'utf8'));
    return inst.status === 'working' && inst.currentTaskId === id;
  } catch (_) {
    return true;
  }
}

/**
 * Archive the copy of <id> at target {state, lane} into queue/done/_archived_no_action/<id>.json, then remove the source.
 * Refusals, in order: lookup-failed, is-kept, sole-copy, ambiguous, lane-active, archive-exists.
 * Placement works on a temp copy, so the source is untouched until the archive copy is verified byte-identical.
 * Every outcome is recorded once through opts.appendHistoryEvent (copy-retired / copy-retire-skipped) and counted in queue/retire-counter.json.
 * History detail holds ids, states, lanes and reasons only.
 */
function retireCopy(pipelineDir, id, target, opts) {
  checkId(id);
  if (!pipelineDir) throw new Error('queue-reconcile: pipelineDir is required');
  const state = target && target.state;
  const lane = (target && target.lane) || null;
  const o = opts || {};
  const record = o.appendHistoryEvent || defaultAppendHistoryEvent;
  const instancesDir = o.instancesDir || process.env.AGENT_MANAGER_INSTANCES_DIR || path.join(pipelineDir, 'instances');
  const archiveDir = path.join(pipelineDir, RETIRE_ARCHIVE);
  const archivePath = path.join(archiveDir, `${id}.json`);

  const finish = (stage, reason) => {
    const base = `id=${id} state=${state} lane=${lane || '-'}`;
    const detail = stage === DONE ? `${base} archived-to=${path.basename(RETIRE_ARCHIVE)}` : `${base} reason=${reason}`;
    const entry = record({ id, history: [] }, stage, detail);
    bumpRetireCounter(pipelineDir, stage);
    return stage === DONE
      ? { action: 'retired', archivePath, historyEntry: entry }
      : { action: 'skipped', reason, historyEntry: entry };
  };

  const copies = copiesOfWithLanes(pipelineDir, id, o.readdir ? { readdir: o.readdir } : undefined);
  const cand = copies.find((c) => c.state === state && (c.lane || null) === lane);
  if (!cand || 'error' in cand) return finish(SKIP, 'lookup-failed');
  const plan = planRetirements(copies);
  if (plan.kept === cand) return finish(SKIP, 'is-kept');
  if (copies.length < 2) return finish(SKIP, 'sole-copy');
  // With a lane named, the ambiguity check judges only that lane's copies, so a same-state copy in another lane does not tie it.
  const judged = lane ? copies.filter((c) => (c.lane || null) === lane) : copies;
  const ambiguous = lane ? planRetirements(judged).ambiguous : plan.ambiguous;
  if (ambiguous) return finish(SKIP, 'ambiguous');
  if (laneActiveOn(instancesDir, lane, id)) return finish(SKIP, 'lane-active');
  if (fs.existsSync(archivePath)) return finish(SKIP, 'archive-exists');

  let bytes;
  try {
    bytes = fs.readFileSync(cand.path);
  } catch (_) {
    return finish(SKIP, 'placement-failed');
  }
  fs.mkdirSync(archiveDir, { recursive: true });
  const tmp = path.join(archiveDir, `.${id}.retire.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, bytes);
    placeNoClobber(tmp, archivePath);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    return finish(SKIP, e.code === 'EEXIST' ? 'archive-exists' : 'placement-failed');
  }

  // Verify before the source is touched. A mismatch keeps the source and the archive copy (P-15).
  let archived = null;
  try {
    archived = fs.readFileSync(archivePath);
  } catch (_) {
    archived = null;
  }
  if (!archived || !archived.equals(bytes)) return finish(SKIP, 'verify-failed');

  try {
    fs.unlinkSync(cand.path);
  } catch (_) {
    return finish(SKIP, 'unlink-failed');
  }
  return finish(DONE, null);
}

module.exports = { reconcileDuplicates, copiesOfWithLanes, planRetirements, sweepDuplicates, retireCopy, PROGRESS_RANK };
