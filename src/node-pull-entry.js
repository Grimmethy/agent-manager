'use strict';

// Daemon dependencies for `node src/node-pull.js --daemon` (FF-3 wiring): the real ensureRepo adapter, a worker-free check (up to AGENT_MANAGER_NODE_MAX_TASKS claimed tasks per node, default 1),
// a pause marker and the optional class filter. buildDaemonDeps(env, overrides) returns { ensureRepo, isWorkerFree, isPaused, classes }.
//   ensureRepo({remoteUrl, baseBranch}): the repo name is the last path segment of remoteUrl without .git; calls src/node-repo-ensure.js
//     ensureRepo({name, remoteUrl, baseBranch}, {env}); a result with ok:false (or no result) throws so pullOnce reports the failure.
//   isWorkerFree(): true only while fewer than AGENT_MANAGER_NODE_MAX_TASKS records in <AGENT_MANAGER_PIPELINE_DIR>/queue/adhoc, queue/pending or queue/drafting/<worker>/ have
//     leasedTo equal to AGENT_MANAGER_NODE_ID (a whole number 1 to 8; unset or invalid means 1, i.e. one claimed task at a time per node). A missing directory is empty; an unreadable directory,
//     an unset node id or an unset pipeline dir count as NOT free (safe). A record that vanishes or is not valid JSON while being read is skipped.
//   isPaused(): true while <AGENT_MANAGER_STATE_DIR or ~/.local/state/agent-manager>/node-pull-paused exists (a marker the owner can touch).
//   classes: AGENT_MANAGER_NODE_CLASSES (comma separated, trimmed, empty entries dropped) when it has an entry, else undefined.
// overrides.ensure replaces the node-repo-ensure function (tests). No timers; Node built-ins only.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PAUSE_MARKER = 'node-pull-paused';

// The repo name for a clone url: the last path segment without a trailing .git. '' when there is none.
function repoNameFromUrl(remoteUrl) {
  const segments = String(remoteUrl || '').split('/').filter(Boolean);
  const last = segments.length ? segments[segments.length - 1] : '';
  return last.replace(/\.git$/, '');
}

function parseClasses(raw) {
  const list = String(raw || '').split(',').map((s) => s.trim()).filter(Boolean);
  return list.length ? list : undefined;
}

function stateDir(env) {
  return env.AGENT_MANAGER_STATE_DIR || path.join(env.HOME || os.homedir(), '.local', 'state', 'agent-manager');
}

// The directories whose records mean "this node still holds a claimed task": adhoc, pending and each worker folder under drafting.
function claimDirs(pipelineDir) {
  const queue = path.join(pipelineDir, 'queue');
  const dirs = [path.join(queue, 'adhoc'), path.join(queue, 'pending')];
  const drafting = path.join(queue, 'drafting');
  let entries = [];
  try {
    entries = fs.readdirSync(drafting, { withFileTypes: true });
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  for (const entry of entries) if (entry.isDirectory()) dirs.push(path.join(drafting, entry.name));
  return dirs;
}

// Sibling queues whose presence of the same file name marks an adhoc/pending record as a dead duplicate (the work already left or stopped).
const DEAD_DUPLICATE_DIRS = ['needs-clarification', 'blocked', 'node-sent', 'node-refused', 'node-outbox'];

// True when queueName (adhoc or pending, relative to <pipelineDir>/queue) holds a record fileName whose exact name also exists in one of DEAD_DUPLICATE_DIRS.
// drafting/<worker> records are never dead. A missing sibling directory counts as empty; other read errors throw.
function isDeadDuplicate(pipelineDir, queueName, fileName) {
  if (queueName !== 'adhoc' && queueName !== 'pending') return false;
  const queue = path.join(pipelineDir, 'queue');
  for (const sibling of DEAD_DUPLICATE_DIRS) {
    let names;
    try {
      names = fs.readdirSync(path.join(queue, sibling));
    } catch (e) {
      if (e.code === 'ENOENT') continue;
      throw e;
    }
    if (names.includes(fileName)) return true;
  }
  return false;
}

// True when the record named fileName in queue queueName (relative to <pipelineDir>/queue) is leased to nodeId and is not a dead duplicate.
// A missing file, invalid JSON, or ENOENT on the sibling directory are treated as "not held".
// Dead-duplicate check only applies to adhoc/pending; drafting records are never dead.
function holdsLeasedTask(pipelineDir, queueName, fileName, nodeId) {
  if (queueName !== 'adhoc' && queueName !== 'pending') {
    // drafting: no dead-duplicate check, just check if leased
    const filePath = path.join(pipelineDir, 'queue', queueName, fileName);
    let record;
    try {
      record = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (e) {
      return false;
    }
    return !!(record && record.leasedTo === nodeId);
  }
  if (isDeadDuplicate(pipelineDir, queueName, fileName)) return false;
  const filePath = path.join(pipelineDir, 'queue', queueName, fileName);
  let record;
  try {
    record = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (e) {
    return false;
  }
  return !!(record && record.leasedTo === nodeId);
}

function countLeasedIn(dir, nodeId, pipelineDir) {
  const queueName = path.relative(path.join(pipelineDir, 'queue'), dir);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    if (e.code === 'ENOENT') return 0;
    throw e;
  }
  let count = 0;
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    // FF-1: a drafting record whose deferUntil is still in the future cannot keep the
    // node at its cap -- it is waiting for a deadline, not doing work. Skip it from the
    // held count (and from isDeadDuplicate checks) so a deferred draft does not block
    // the node from picking up new work.
    if (queueName.startsWith('drafting/')) {
      const filePath = path.join(pipelineDir, 'queue', queueName, name);
      let record;
      try {
        record = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      } catch (e) {
        continue;
      }
      if (record && record.deferUntil) {
        const until = Date.parse(record.deferUntil);
        if (Number.isFinite(until) && until > Date.now()) continue;
      }
    }
    if (holdsLeasedTask(pipelineDir, queueName, name, nodeId)) count += 1;
  }
  return count;
}

// A task record carries two real timestamps (checked on grimm's queue, 2026-12-03): claimedAt (the claim) and createdAt. The earlier code of this function compared attemptAt and
// leaseAt, which no record has (0 of 42 leased records and 0 of 63 terminal copies), so no duplicate was ever recognised and every stale copy counted as held.
// stampOf(record, field) is that field as epoch ms, or NaN when it is missing or unreadable.
function stampOf(record, field) {
  if (!record || record[field] == null) return NaN;
  const t = Date.parse(record[field]);
  return Number.isFinite(t) ? t : NaN;
}
// The newest claimedAt and the newest createdAt among the copies of one file name in the terminal queues (needs-clarification, blocked, node-sent, node-refused, node-outbox, the
// same DEAD_DUPLICATE_DIRS list). The map is keyed by FILE NAME, like isDeadDuplicate; a copy whose record is unreadable still marks the name as present.
function buildTerminalStamps(pipelineDir) {
  const queue = path.join(pipelineDir, 'queue');
  const map = new Map();
  for (const dir of DEAD_DUPLICATE_DIRS) {
    let entries;
    try {
      entries = fs.readdirSync(path.join(queue, dir), { withFileTypes: true });
    } catch (e) {
      if (e.code === 'ENOENT') continue;
      throw e;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      let record = null;
      try {
        record = JSON.parse(fs.readFileSync(path.join(queue, dir, entry.name), 'utf8'));
      } catch (e) {
        // unreadable: the name still counts as present, with no stamps
      }
      const cur = map.get(entry.name) || { claimedAt: NaN, createdAt: NaN };
      const claimed = stampOf(record, 'claimedAt');
      const created = stampOf(record, 'createdAt');
      if (Number.isFinite(claimed) && !(claimed <= cur.claimedAt)) cur.claimedAt = claimed;
      if (Number.isFinite(created) && !(created <= cur.createdAt)) cur.createdAt = created;
      map.set(entry.name, cur);
    }
  }
  return map;
}
// True when this adhoc/pending record is a NEWER attempt than every terminal copy of its name: they have the same field (claimedAt, else createdAt) readable on both sides and
// the record's is strictly later. Anything else (equal, older, or not comparable) means the terminal copy is the same or a later attempt, so the record is a dead duplicate.
function isNewerAttempt(record, terminal) {
  for (const field of ['claimedAt', 'createdAt']) {
    const mine = stampOf(record, field);
    if (Number.isFinite(mine) && Number.isFinite(terminal[field])) return mine > terminal[field];
  }
  return false;
}
// How many claimed tasks this node holds, with duplicate-aware suppression: a record leased to nodeId in adhoc/ or pending/ whose exact file name also sits in a terminal queue is a dead
// duplicate (duplicates_ignored) unless it is a newer attempt than that copy (isNewerAttempt, a requeue after a block). drafting/<worker> records are never dead. A drafting record
// whose deferUntil is still in the future is skipped from every count (FF-1). Returns { held_total, held_counted, duplicates_ignored }; held_total counts every leased record.
function countHeldTasks(pipelineDir, nodeId) {
  const terminalStamps = buildTerminalStamps(pipelineDir);
  let held_total = 0;
  let held_counted = 0;
  let duplicates_ignored = 0;
  for (const dir of claimDirs(pipelineDir)) {
    const queueName = path.relative(path.join(pipelineDir, 'queue'), dir);
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch (e) {
      if (e.code === 'ENOENT') continue;
      throw e;
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      let record;
      try {
        record = JSON.parse(fs.readFileSync(path.join(pipelineDir, 'queue', queueName, name), 'utf8'));
      } catch (e) {
        continue;
      }
      if (queueName.startsWith('drafting/') && record && record.deferUntil) {
        const until = Date.parse(record.deferUntil);
        if (Number.isFinite(until) && until > Date.now()) continue;
      }
      if (!record || record.leasedTo !== nodeId) continue;
      held_total += 1;
      const terminal = queueName === 'adhoc' || queueName === 'pending' ? terminalStamps.get(name) : undefined;
      if (terminal !== undefined && !isNewerAttempt(record, terminal)) duplicates_ignored += 1;
      else held_counted += 1;
    }
  }
  return { held_total, held_counted, duplicates_ignored };
}
// AGENT_MANAGER_NODE_MAX_TASKS: a whole number from 1 to 8 (surrounding spaces allowed); unset, empty or anything else means 1. Never throws.
function maxTasks(env) {
  try {
    const raw = env && typeof env.AGENT_MANAGER_NODE_MAX_TASKS === 'string' ? env.AGENT_MANAGER_NODE_MAX_TASKS.trim() : '';
    if (!/^[0-9]+$/.test(raw)) return 1;
    const n = parseInt(raw, 10);
    return n >= 1 && n <= 8 ? n : 1;
  } catch (e) {
    return 1;
  }
}

// The task ids this node already has a copy of, for the claim request's held list: every record in adhoc, pending and each drafting folder, then each terminal folder of DEAD_DUPLICATE_DIRS (a task
// this node handled before). The registry never offers a task named here again, so a task that came back from this node, was refused or blocked there is not pulled a second time. Ids are file names
// without .json, each once, in that order, at most `limit` of them (the registry reads at most MAX_HELD_IDS). Missing folders count as empty; never throws.
const MAX_HELD_IDS = 1000;
function heldTaskIds(pipelineDir, limit = MAX_HELD_IDS) {
  const ids = [];
  const seen = new Set();
  const queue = path.join(String(pipelineDir || ''), 'queue');
  const dirs = [...claimDirs(pipelineDir), ...DEAD_DUPLICATE_DIRS.map((d) => path.join(queue, d))];
  for (const dir of dirs) {
    let names;
    try { names = fs.readdirSync(dir); } catch (e) { continue; }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      if (seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
      if (ids.length >= limit) return ids;
    }
  }
  return ids;
}

// The ids of the records a node is working or about to ship: queue/adhoc, queue/pending, queue/drafting/<lane> and queue/node-outbox, each once, at most `limit`. The registry reads it as `inflight`
// and releases the node's dispatch claims for any other task. Missing folders count as empty; never throws.
const MAX_INFLIGHT_IDS = 200;
function inFlightTaskIds(pipelineDir, limit = MAX_INFLIGHT_IDS) {
  const queue = path.join(String(pipelineDir || ''), 'queue');
  const dirs = [...claimDirs(pipelineDir), path.join(queue, 'node-outbox')];
  const ids = [];
  const seen = new Set();
  for (const dir of dirs) {
    let names;
    try { names = fs.readdirSync(dir); } catch (e) { continue; }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      if (seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
      if (ids.length >= limit) return ids;
    }
  }
  return ids;
}

// The ids of the records in queue/blocked, newest first, at most `limit` (the registry reads it as `blocked`): the tasks the node ended as blocked or refused. Never throws.
const MAX_BLOCKED_IDS = 200;
function blockedTaskIds(pipelineDir, limit = MAX_BLOCKED_IDS) {
  const dir = path.join(String(pipelineDir || ''), 'queue', 'blocked');
  let names;
  try { names = fs.readdirSync(dir); } catch (e) { return []; }
  const rows = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    let mtime = 0;
    try { mtime = fs.statSync(path.join(dir, name)).mtimeMs; } catch (e) { continue; }
    rows.push({ id: name.slice(0, -5), mtime });
  }
  rows.sort((a, b) => b.mtime - a.mtime || (a.id < b.id ? -1 : 1));
  return rows.slice(0, limit).map((r) => r.id);
}

// The detail of each id in queue/blocked: blockedReason as reason, plus the optional agentic fields only when the record has them. An unreadable or unparsable record gives { id }. Never throws.
function blockedTaskDetails(pipelineDir, ids) {
  const dir = path.join(String(pipelineDir || ''), 'queue', 'blocked');
  const list = Array.isArray(ids) ? ids : [];
  return list.map((id) => {
    let rec;
    try { rec = JSON.parse(fs.readFileSync(path.join(dir, String(id) + '.json'), 'utf8')); } catch (e) { return { id }; }
    if (!rec || typeof rec !== 'object') return { id };
    const out = { id, reason: rec.blockedReason };
    for (const key of ['priorPartialDiff', 'agenticContinuationNote', 'agenticContinuationCount', 'isAgenticContinuation']) {
      if (rec[key] !== undefined) out[key] = rec[key];
    }
    return out;
  });
}

// The blocked details to send now: ids in the order given, skipping any whose file mtime equals ackedMtimes[id]. A detail whose full size is over maxBytes is sent with reason only and diffOmitted: true (priorPartialDiff is never cut). A detail that does not fit the remaining budget goes to deferred and its mtime is not recorded. Returns { details, mtimes, deferred }. Never throws.
function planBlockedDetails(pipelineDir, ids, ackedMtimes, maxBytes) {
  const dir = path.join(String(pipelineDir || ''), 'queue', 'blocked');
  const acked = ackedMtimes && typeof ackedMtimes === 'object' ? ackedMtimes : {};
  const budget = Number.isFinite(maxBytes) ? maxBytes : Infinity;
  const details = [];
  const mtimes = {};
  const deferred = [];
  let used = 0;
  const list = Array.isArray(ids) ? ids : [];
  for (const id of list) {
    let mtimeMs = null;
    try { mtimeMs = fs.statSync(path.join(dir, String(id) + '.json')).mtimeMs; } catch (e) { mtimeMs = null; }
    if (mtimeMs !== null && acked[id] === mtimeMs) continue;
    const [full] = blockedTaskDetails(pipelineDir, [id]);
    let detail = full;
    if (Buffer.byteLength(JSON.stringify(full)) > budget) {
      detail = { id, reason: full.reason, diffOmitted: true };
    }
    const size = Buffer.byteLength(JSON.stringify(detail));
    if (used + size > budget) {
      deferred.push(id);
      continue;
    }
    used += size;
    details.push(detail);
    if (mtimeMs !== null) mtimes[id] = mtimeMs;
  }
  return { details, mtimes, deferred };
}

function buildDaemonDeps(env = process.env, overrides = {}) {
  const ensure = overrides.ensure || ((spec, opts) => require('./node-repo-ensure.js').ensureRepo(spec, opts));
  const countBehind = overrides.countBehind || ((codeSha, masterSha) => {
    // Default: query the registry to count commits behind. Returns null when unknown.
    // Production wiring would call the registry's /drift/count endpoint.
    return null;
  });
  return {
    ensureRepo: async (info) => {
      const remoteUrl = info && info.remoteUrl;
      const name = repoNameFromUrl(remoteUrl);
      if (!name) throw new Error('cannot derive a repo name from the remote url');
      const result = ensure({ name, remoteUrl, baseBranch: info && info.baseBranch }, { env });
      if (!result || result.ok !== true) throw new Error((result && result.reason) || 'ensureRepo failed');
      return result;
    },
    isWorkerFree: () => {
      const pipelineDir = String(env.AGENT_MANAGER_PIPELINE_DIR || '').trim();
      const nodeId = String(env.AGENT_MANAGER_NODE_ID || '').trim();
      if (!pipelineDir || !nodeId) return false;
      try {
        const { held_counted } = countHeldTasks(pipelineDir, nodeId);
        return held_counted < maxTasks(env);
      } catch (e) {
        return false;
      }
    },
    isPaused: () => fs.existsSync(path.join(stateDir(env), PAUSE_MARKER)),
    heldIds: () => heldTaskIds(String(env.AGENT_MANAGER_PIPELINE_DIR || '').trim()),
    inFlightIds: () => inFlightTaskIds(String(env.AGENT_MANAGER_PIPELINE_DIR || '').trim()),
    blockedIds: () => blockedTaskIds(String(env.AGENT_MANAGER_PIPELINE_DIR || '').trim()),
    classes: parseClasses(env.AGENT_MANAGER_NODE_CLASSES),
    codeSha: env.AGENT_MANAGER_NODE_CODE_SHA || null,
    masterSha: env.AGENT_MANAGER_REGISTRY_MASTER_SHA || null,
    countBehind,
  };
}

module.exports = { blockedTaskDetails, planBlockedDetails, heldTaskIds, MAX_HELD_IDS, inFlightTaskIds, MAX_INFLIGHT_IDS, blockedTaskIds, MAX_BLOCKED_IDS, buildDaemonDeps, repoNameFromUrl, parseClasses, PAUSE_MARKER, maxTasks, countHeldTasks, isDeadDuplicate };
