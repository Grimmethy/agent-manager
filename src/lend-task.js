'use strict';

// Lend client (multi-node plan, piece 5a): lends one task from wok to a node and takes it back when the lease expires.
//
//   node src/lend-task.js lend <taskId> <nodeId> --url <node intake /lend url> --token-file <file>
//   node src/lend-task.js reclaim
//
// lend: finds the task record in <AGENT_MANAGER_PIPELINE_DIR>/queue/pending (else queue/adhoc), refuses one that already has `leasedTo`, takes a lease
// (src/lease-ledger.js), POSTs {task, lease} to the node intake (src/node-intake-server.js POST /lend) with the lender token read from the file, and on a
// 2xx answer stamps `leasedTo: <nodeId>` into wok's own record, so no worker on wok claims it any more (src/node-affinity.js). On any failure the lease is
// cancelled and the record is left exactly as it was. reclaim: expires the leases whose time has come and removes `leasedTo` from wok's record when it still
// names the node of the expired lease, so the task goes back to wok's pool. Exit codes: 0 ok, 3 refused or failed, 2 usage. Nothing runs this by itself.

const fs = require('fs');
const path = require('path');
const { lendLease, cancelLease, expireLeases, listLeases } = require('./lease-ledger.js');
const { appendHistoryEvent } = require('./task-history.js');
const { httpPost } = require('./review-package.js');
const { writeJsonAtomicSync } = require('./atomic-write.js');
const { hasLiveDispatchClaim } = require('./dispatch-hold.js');

const POST_TIMEOUT_MS = 15000;
const QUEUES = ['pending', 'adhoc'];

// Strip the plan-limit deferUntil field from a task copy. The node is a different
// account, so a lent copy must never carry a plan-limit deferral set by this
// machine's worker. The canonical home of this helper is src/draft-quota.js
// (stripPlanLimitDeferral); it is defined locally here because that dependency
// (HUB0803-0/1) has not landed yet. Once it does, replace this with an import.
function stripPlanLimitDeferral(task) {
  if (!task || typeof task !== 'object') return task;
  const { deferUntil: _skip, ...rest } = task;
  return rest;
}

// The queue file of a task on this machine, or null.
function findRecordFile(pipelineDir, taskId) {
  for (const q of QUEUES) {
    const file = path.join(pipelineDir, 'queue', q, `${taskId}.json`);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
}

function readToken(tokenFile) {
  try { return fs.readFileSync(tokenFile, 'utf8').trim(); } catch (e) { return ''; }
}

async function lendTask({ taskId, nodeId, pipelineDir, url, tokenFile, post = httpPost, now = Date.now(), env = process.env } = {}) {
  if (!taskId || !nodeId || !pipelineDir || !url) return { ok: false, reason: 'taskId, nodeId, pipelineDir and url are required' };
  const file = findRecordFile(pipelineDir, taskId);
  if (!file) return { ok: false, reason: `task ${taskId} is not in queue/pending or queue/adhoc` };
  const record = readJson(file);
  if (!record || typeof record !== 'object') return { ok: false, reason: 'the task record is not readable' };
  if (record.leasedTo) return { ok: false, reason: `task ${taskId} is already leased to ${record.leasedTo}` };
  const token = readToken(tokenFile);
  if (!token) return { ok: false, reason: 'the lender token file is missing or empty' };
  const lease = lendLease(taskId, nodeId, { now, env });
  if (!lease) return { ok: false, reason: `task ${taskId} already has a live lease` };
  let status = 0;
  try {
    const lentTask = stripPlanLimitDeferral(record);
    const res = await post(url, { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, JSON.stringify({ task: lentTask, lease: { taskId, nodeId, expiresAt: lease.expiresAt } }), POST_TIMEOUT_MS);
    status = Number(res && res.status) || 0;
  } catch (e) {
    status = 0;
  }
  if (status < 200 || status >= 300) {
    cancelLease(taskId, { env });
    return { ok: false, reason: status ? `the node answered ${status}` : 'the node could not be reached' };
  }
  const current = fs.existsSync(file) ? readJson(file) : null;
  if (!current) return { ok: false, reason: 'the record left the queue while lending; the node has it and the lease stays lent' };
  writeJsonAtomicSync(file, { ...current, leasedTo: nodeId });
  return { ok: true, reason: '', lease };
}

// Drops `leasedTo` from the record of taskId in every pipeline dir, but only where it still names nodeId. Returns the files changed.
function clearLeasedToInDirs(pipelineDirs, taskId, nodeId, note) {
  const changed = [];
  for (const dir of pipelineDirs) {
    const file = findRecordFile(dir, taskId);
    const record = file ? readJson(file) : null;
    if (record && record.leasedTo === nodeId) {
      delete record.leasedTo;
      if (note) appendHistoryEvent(record, note.stage, note.detail);
      writeJsonAtomicSync(file, record);
      changed.push(file);
    }
  }
  return changed;
}

// Expires due leases and takes the tasks back. pipelineDirs (an array) takes the record back in EVERY dir: expireLeases hands each expired
// lease out once, so a caller that loops over dirs and calls this per dir only ever cleared the first dir (wok kept leasedTo on the others,
// 2026-11-18). A single pipelineDir still works. Returns the expired leases.
function reclaimExpired({ pipelineDir, pipelineDirs, now = Date.now(), env = process.env } = {}) {
  const dirs = Array.isArray(pipelineDirs) && pipelineDirs.length ? pipelineDirs : [pipelineDir];
  const expired = expireLeases({ now, env });
  for (const lease of expired) clearLeasedToInDirs(dirs.filter(Boolean), lease.taskId, lease.nodeId);
  return expired;
}

// The node reported the task blocked (its record sits in the node's queue/blocked or queue/needs-clarification): take the task back and
// leave a trace on wok's record, history 'node-blocked <nodeId>' with the node's reason. Returns the files changed.
function applyNodeBlock({ pipelineDirs, taskId, nodeId, reason = '' } = {}) {
  const detail = reason ? `${nodeId}: ${reason}` : String(nodeId);
  return clearLeasedToInDirs((pipelineDirs || []).filter(Boolean), taskId, nodeId, { stage: `node-blocked ${nodeId}`, detail });
}

// Heals a record that still names a node while the ledger row for it is no longer 'lent' (expired or returned): clears leasedTo. Runs from
// the claim path, no timer. Walks both ledger rows and queue records so orphaned record references (where leasedTo has no corresponding ledger row)
// are also cleared with a 'lease-healed-no-row' history event. Returns the task ids healed.
function releaseStaleLeasedTo({ pipelineDirs = [], env = process.env } = {}) {
  const healed = new Map();
  const dirs = pipelineDirs.filter(Boolean);

  // Walk ledger rows: clear leasedTo where the row is no longer 'lent'.
  for (const row of listLeases(env)) {
    if (!row || row.state === 'lent' || !row.taskId || !row.nodeId) continue;
    const changed = clearLeasedToInDirs(dirs, row.taskId, row.nodeId);
    if (changed.length) {
      if (!healed.has(row.taskId)) healed.set(row.taskId, { nodeId: row.nodeId, source: 'ledger' });
    }
  }

  // Walk queue records: clear leasedTo where there is no ledger row at all for it.
  const rows = listLeases(env);
  const taskIdsWithRows = new Set(rows.map((r) => r.taskId));
  for (const dir of dirs) {
    for (const q of QUEUES) {
      const queueDir = path.join(dir, 'queue', q);
      let files;
      try { files = fs.readdirSync(queueDir).filter((f) => f.endsWith('.json')); } catch (e) { continue; }
      for (const file of files) {
        const taskId = file.replace(/\.json$/, '');
        const record = readJson(path.join(queueDir, file));
        if (!record || typeof record !== 'object' || !record.leasedTo) continue;
        if (taskIdsWithRows.has(taskId)) continue;
        // A task a node holds through a LIVE dispatch-queue claim has no lease row by design: its stamp stays while the claim is live (src/dispatch-hold.js).
        if (hasLiveDispatchClaim(taskId, record.leasedTo, { env })) continue;
        const nodeId = record.leasedTo;
        delete record.leasedTo;
        appendHistoryEvent(record, 'lease-healed-no-row', JSON.stringify({ type: 'lease-healed-no-row', node: nodeId, recordId: taskId }));
        writeJsonAtomicSync(path.join(queueDir, file), record);
        if (!healed.has(taskId)) healed.set(taskId, { nodeId, source: 'record' });
      }
    }
  }

  return Array.from(healed.keys());
}

// P-4 (step 1 of 3): a record that cannot be read, parsed or written is a failure state, not a silent skip. The walk leaves that record as it is,
// goes on with the next, and returns the failure as `failed: [{ file, reason }]`. The record keeps its lease stamp, so the next heartbeat pass
// tries it again: that is the retry. Step 2 moves the caller over and passes a non-empty `failed` on.
function failureReason(e) { return e && e.message ? e.message : String(e); }

// The text of a record, or null when the file is gone: a lane moved the record to another folder during the pass, which is not a failure.
async function readRecordText(file) {
  try { return await fs.promises.readFile(file, 'utf8'); } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
}

// Reads one record file with fs.promises.readFile and parses it only when its text contains 'leasedTo'. When pick(record) returns a result (null
// means leave it), leasedTo is dropped and the optional history event appended. The record is re-read right before the write, so a change made in
// between is not overwritten. Returns null when nothing was cleared, else { nodeId }. Throws on a read, parse or write failure.
async function clearStampFileAsync(file, pick) {
  const text = await readRecordText(file);
  if (text === null) return null;
  if (!text.includes('leasedTo')) return null;
  const record = JSON.parse(text);
  if (!record || typeof record !== 'object' || !record.leasedTo) return null;
  const hit = pick(record);
  if (!hit) return null;
  const again = await readRecordText(file);
  if (again === null) return null;
  const fresh = JSON.parse(again);
  if (!fresh || typeof fresh !== 'object' || fresh.leasedTo !== record.leasedTo) return null;
  const nodeId = fresh.leasedTo;
  delete fresh.leasedTo;
  if (hit.event) appendHistoryEvent(fresh, hit.event.stage, hit.event.detail);
  writeJsonAtomicSync(file, fresh);
  return { nodeId };
}

// Async twin of clearLeasedToInDirs (same stamp, same note). Returns { changed, failed }.
async function clearLeasedToInDirsAsync(pipelineDirs, taskId, nodeId, note) {
  const changed = [];
  const failed = [];
  for (const dir of pipelineDirs) {
    const file = findRecordFile(dir, taskId);
    if (!file) continue;
    try {
      const res = await clearStampFileAsync(file, (r) => (r.leasedTo === nodeId ? { event: note ? { stage: note.stage, detail: note.detail } : null } : null));
      if (res) changed.push(file);
    } catch (e) {
      // P-4: the record keeps its lease stamp; the next heartbeat pass retries it (see failureReason above).
      failed.push({ file, reason: failureReason(e) });
    }
  }
  return { changed, failed };
}

// Async twin of releaseStaleLeasedTo (same ledger walk, same queue walk, same live dispatch claim exception, same lease-healed-no-row history
// line). Reads one file at a time and yields between files, so a heartbeat is answered during a long pass. Returns { healed, failed }.
async function releaseStaleLeasedToAsync({ pipelineDirs = [], env = process.env } = {}) {
  const healed = new Map();
  const failed = [];
  const dirs = pipelineDirs.filter(Boolean);
  const rows = listLeases(env);

  // Walk ledger rows: clear leasedTo where the row is no longer 'lent'.
  for (const row of rows) {
    if (!row || row.state === 'lent' || !row.taskId || !row.nodeId) continue;
    const res = await clearLeasedToInDirsAsync(dirs, row.taskId, row.nodeId);
    failed.push(...res.failed);
    if (res.changed.length && !healed.has(row.taskId)) healed.set(row.taskId, { nodeId: row.nodeId, source: 'ledger' });
  }

  // Walk queue records: clear leasedTo where there is no ledger row at all for it.
  const taskIdsWithRows = new Set(rows.map((r) => r.taskId));
  for (const dir of dirs) {
    for (const q of QUEUES) {
      const queueDir = path.join(dir, 'queue', q);
      let files;
      try { files = (await fs.promises.readdir(queueDir)).filter((f) => f.endsWith('.json')); } catch (e) {
        // A queue folder that does not exist holds nothing to clear. Any other failure is returned like a failed record; the next heartbeat pass reads the folder again.
        if (!e || e.code !== 'ENOENT') failed.push({ file: queueDir, reason: failureReason(e) });
        files = [];
      }
      for (const file of files) {
        const taskId = file.replace(/\.json$/, '');
        const full = path.join(queueDir, file);
        try {
          const res = await clearStampFileAsync(full, (r) => {
            if (taskIdsWithRows.has(taskId)) return null;
            // A task a node holds through a LIVE dispatch-queue claim has no lease row by design: its stamp stays while the claim is live (src/dispatch-hold.js).
            if (hasLiveDispatchClaim(taskId, r.leasedTo, { env })) return null;
            return { event: { stage: 'lease-healed-no-row', detail: JSON.stringify({ type: 'lease-healed-no-row', node: r.leasedTo, recordId: taskId }) } };
          });
          if (res && !healed.has(taskId)) healed.set(taskId, { nodeId: res.nodeId, source: 'record' });
        } catch (e) {
          // P-4: the record keeps its lease stamp; the next heartbeat pass retries it (see failureReason above).
          failed.push({ file: full, reason: failureReason(e) });
        }
      }
    }
  }

  return { healed: Array.from(healed.keys()), failed };
}

function flag(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

async function main(argv, env = process.env, deps = {}, out = (s) => process.stdout.write(`${s}\n`)) {
  const [cmd, taskId, nodeId] = argv;
  const pipelineDir = String(env.AGENT_MANAGER_PIPELINE_DIR || '').trim();
  if (!pipelineDir) { process.stderr.write('AGENT_MANAGER_PIPELINE_DIR must be set\n'); return 2; }
  if (cmd === 'reclaim') {
    out(JSON.stringify(reclaimExpired({ pipelineDir, env })));
    return 0;
  }
  const url = flag(argv, '--url');
  const tokenFile = flag(argv, '--token-file');
  if (cmd !== 'lend' || !taskId || !nodeId || !url || !tokenFile) {
    process.stderr.write('usage: node src/lend-task.js lend <taskId> <nodeId> --url <url> --token-file <file> | reclaim\n');
    return 2;
  }
  const r = await lendTask({ taskId, nodeId, pipelineDir, url, tokenFile, env, ...deps });
  out(JSON.stringify({ ok: r.ok, reason: r.reason }));
  return r.ok ? 0 : 3;
}

if (require.main === module) main(process.argv.slice(2)).then((code) => { process.exitCode = code; });

module.exports = { lendTask, reclaimExpired, applyNodeBlock, releaseStaleLeasedTo, releaseStaleLeasedToAsync, clearLeasedToInDirs, clearLeasedToInDirsAsync, findRecordFile, main, POST_TIMEOUT_MS };
