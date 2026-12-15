'use strict';

// work-queue-records.js -- every task record of the registered queues, for the Work queue page (Feature Forge entry work-queue-data-and-page, FF-6).
// The list of records comes from the folder listings alone, so the filter counts are those of the queue folders. What a row's line needs from inside a record
// (its title, whether it is an ad-hoc task or a piece of a hub) is kept in a small index file, keyed by the file's time and size: only a new or changed record
// is read again. Records in done/ are never read for the list: their folder says all a filter needs.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeAtomicSync } = require('./atomic-write.js');
const { classify, FAIL_STAGES } = require('./lib/failure-reader.js');

const STATES = ['adhoc', 'pending', 'drafting', 'review', 'approved', 'blocked', 'needs-clarification', 'awaiting-confirm', 'coordinating', 'done'];
const INDEX_VERSION = 2;

function indexPath(env) {
  return String(env.AGENT_MANAGER_WORK_QUEUE_INDEX || '').trim() || path.join(env.HOME || os.homedir(), '.local', 'state', 'agent-manager', 'work-queue-record-index.json');
}

// A folder's entries; a folder that is not there (or cannot be listed) holds nothing.
function entries(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

function realDir(dir) {
  try { return fs.realpathSync(dir); } catch { return path.resolve(dir); }
}

// The registered projects once each: the registry can list one folder under two paths (a symlink).
function pipelines(registry) {
  const seen = new Map();
  for (const p of registry) {
    if (!p.pipelineDir) continue;
    const dir = realDir(p.pipelineDir);
    if (!seen.has(dir)) seen.set(dir, { label: p.label || null, dir });
  }
  return [...seen.values()];
}

// project: 'all' (or nothing), a registry label, or 'active' with the active project's pipeline folder.
function scoped(registry, project, activeDir) {
  const all = pipelines(registry);
  if (!project || project === 'all') return all;
  if (project === 'active') {
    if (!activeDir) return [];
    const dir = realDir(activeDir);
    const found = all.filter((p) => p.dir === dir);
    return found.length ? found : [{ label: 'active', dir }];
  }
  return all.filter((p) => p.label === project);
}

// One row per task of a project: {id, project, dir, state, states, file, mtimeMs, size}. A record that sits in two state folders is one row that counts
// under both; `state` is the first of them.
function listRecords(projects) {
  const found = new Map();
  for (const p of projects) {
    for (const state of STATES) {
      const stateDir = path.join(p.dir, 'queue', state);
      const dirs = [stateDir];
      if (state === 'drafting') for (const d of entries(stateDir)) if (d.isDirectory()) dirs.push(path.join(stateDir, d.name));
      for (const dir of dirs) {
        for (const entry of entries(dir)) {
          if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
          const file = path.join(dir, entry.name);
          let stat;
          try { stat = fs.statSync(file); } catch { continue; } // moved on between listing and reading
          const id = entry.name.slice(0, -5);
          const key = `${p.dir}\n${id}`;
          const row = found.get(key);
          if (row) {
            if (!row.states.includes(state)) row.states.push(state);
          } else found.set(key, { id, project: p.label, dir: p.dir, state, states: [state], file, mtimeMs: stat.mtimeMs, size: stat.size });
        }
      }
    }
  }
  return [...found.values()];
}

// The failure class of a record's last failure (the Failures tab's own classes, src/lib/failure-reader.js); '' when it never failed.
function causeOf(record) {
  const history = Array.isArray(record.history) ? record.history : [];
  const last = history.filter((h) => h && FAIL_STAGES.has(h.stage)).pop();
  if (last) return classify(last.detail, record);
  return record.blockedReason || record.needsClarification ? classify('', record) : '';
}

// What the list needs from inside one record. null when it cannot be read.
function summaryOf(file) {
  let record;
  try { record = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  if (!record || typeof record !== 'object') return null;
  return {
    title: typeof record.title === 'string' ? record.title : '',
    adhoc: record.domain === 'adhoc',
    piece: !!(record.parentHub || record.decomposedFrom),
    friction: record.kind === 'friction',
    createdAt: String(record.createdAt || (Array.isArray(record.history) && record.history[0] && record.history[0].at) || ''),
    cause: causeOf(record),
    dependsOn: [].concat(record.dependsOn || []).filter((d) => typeof d === 'string' && d),
  };
}

// Sets `summary` on every record that is not in done/, reading only what the index does not have. An index that cannot be read is built again; one that
// cannot be written is said on stderr and costs time, never a wrong row.
function summarize(records, env, { prune = false } = {}) {
  const file = indexPath(env);
  let saved = {};
  try {
    const index = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (index && index.version === INDEX_VERSION && index.files) saved = index.files;
  } catch { /* none yet, or damaged */ }
  const next = prune ? {} : Object.assign({}, saved);
  let changed = false;
  for (const r of records) {
    if (r.state === 'done') continue;
    const had = saved[r.file];
    if (had && had.mtimeMs === r.mtimeMs && had.size === r.size) {
      r.summary = had.summary;
      next[r.file] = had;
    } else {
      r.summary = summaryOf(r.file);
      next[r.file] = { mtimeMs: r.mtimeMs, size: r.size, summary: r.summary };
      changed = true;
    }
  }
  if (prune && Object.keys(saved).some((k) => !(k in next))) changed = true;
  if (!changed) return records;
  try {
    writeAtomicSync(file, JSON.stringify({ version: INDEX_VERSION, files: next }));
  } catch (e) {
    process.stderr.write(`work-queue: the record index could not be saved (${e.code || e.message})\n`);
  }
  return records;
}

// Whether the record is one the old Adhoc Tasks tab lists: an ad-hoc task that is not done.
function isAdhoc(r) {
  return r.state !== 'done' && (r.state === 'adhoc' || r.id.startsWith('adhoc-') || !!(r.summary && r.summary.adhoc));
}

// The row's kind when the order file does not give one.
function kindOfRecord(r) {
  if (r.state === 'coordinating') return 'hub';
  if (r.summary && r.summary.friction) return 'fix';
  if (r.state !== 'done' && r.summary && r.summary.piece) return 'lane';
  return isAdhoc(r) ? 'adhoc' : 'task';
}

// The statuses a record counts under in the queue filters: its state folders, and 'adhoc' for an ad-hoc task.
function filterStatuses(r) {
  return isAdhoc(r) && !r.states.includes('adhoc') ? r.states.concat('adhoc') : r.states;
}

module.exports = { STATES, indexPath, pipelines, scoped, listRecords, summarize, isAdhoc, kindOfRecord, filterStatuses };
