'use strict';

// Node intake for the node registry (src/node-registry.js): the small HTTP endpoints other machines call, kept separate from the dashboard on purpose.
//
// Why not a dashboard route: the dashboard binds loopback by default and, when it is opened to the LAN, protects EVERY write endpoint with one shared secret
// (lan_mutation_gate in python/dashboard/app.py). A node client holding that secret could merge branches. Here a node holds only its own token, and the
// server accepts nothing but these node routes.
//
//   POST /heartbeat    Authorization: Bearer <that node's token>, JSON {id, address?, state, load, freeRamGb, paused, at}
//                      -> 200 {ok: true, globalPause: bool, serverTime: ISO, concurrencyCap: int|null (the node's record)}
//                      A node whose behindSince (its codeSha differs from wok's published sha) is older than AGENT_MANAGER_NODE_BEHIND_MIN minutes (default 30) gets ONE
//                      summary notice per episode (key node-behind:<id>:<stamp>), and one recovered notice (node-behind-recovered:<id>:<stamp>) when it matches again after
//                      such a notice. Notices are best effort: a failing notifier never changes the reply.
//                      The reply also carries skillsSha (the skills-repo sha recorded last, src/node-registry.js recordSkillsSha, or null); a node whose skillsSha differs
//                      for AGENT_MANAGER_NODE_BEHIND_MIN minutes gets one notice per episode too (keys node-skills-behind:<id>:<stamp>, node-skills-recovered:<id>:<stamp>).
//   POST /skills-sha   JSON {id, sha} -> 200 {ok: true, sha, at, by: id}: a session on that node pushed the skills repo; 400 for a sha that is not 40 hex characters
//   POST /claim        JSON {id, held?, classes?} -> 200 {ok: true, task, lease, repo} | 200 {ok: true, task: null, retryAfterSec: 60}
//                      (a paused node always gets the retryAfterSec answer)
//   POST /event        JSON {id, taskId, event} -> 200 {ok: true}; 400 on an event outside drafted/reviewed/applied/merged/blocked/failed;
//                      503 {ok: false, error: 'events unavailable'} when no recordEvent is injected
//                      JSON {id, event: 'shutting-down'} (no taskId) -> 200 {ok: true}: a node event, posted by wok's crash-recover unit at the moment it stops
//                      (ExecStop, src/announce-shutdown.js). It is kept in memory and named in every /heartbeat and /claim reply as
//                      shuttingDown: {id, at} until that node next sends a heartbeat or a claim; an injected recordNodeEvent({id, event, at}) is also called.
//                      src/node-pull.js uses it to hold back recovery (SSH / Wake-on-LAN) of a machine that stopped on purpose.
//   POST /release      JSON {id, taskId} -> 200 {ok: true}; 409 unless the lease on taskId belongs to this node
//   400 bad or oversized body or an unusable field, 401 missing or wrong token (the same answer for an unknown node, so ids cannot be probed),
//   403 the request does not come from the address the node was registered with, 404 any other path, 405 any other method on a node route.
//
// globalPause is true while a global pause marker (src/worker-switch.js _pause-global) is active on this machine and was not itself set from wok's heartbeat
// reply, so a node that applied the pause cannot echo it back. Every heartbeat is followed by sweepStale(), so one node's heartbeat checks all the others.
//
// Settings: AGENT_MANAGER_NODES_BIND (default 127.0.0.1; set it to the LAN address to accept other machines), AGENT_MANAGER_NODES_PORT (default 7471).
// Run: node src/node-registry-server.js

const fs = require('fs');
const http = require('http');
const path = require('path');
const { verifyToken, recordHeartbeat, loadNodes, pauseHoldsNodeWork, sweepStale, publishedSha, behindTooLong, markBehindNotified, recordSkillsSha, readSkillsSha } = require('./node-registry.js');
const { notify } = require('./notify.js');
const { readPause } = require('./worker-switch.js');
const { claimNext } = require('./node-claim.js');
const { leaseFor, returnLease, settleExpired, findOrphanedLeasedTo, listLeases } = require('./lease-ledger.js');
const { armSettle, disarmSettle } = require('./lease-settle-timer.js');
const { makeAskNode } = require('./node-status-client.js');
const { findRecordFile, releaseStaleLeasedToAsync, reclaimExpired, applyNodeBlock } = require('./lend-task.js');
const { withoutLiveDispatchClaims, hasLiveDispatchClaim } = require('./dispatch-hold.js');
const { dispatchRelease, releaseUnheldNodeClaims } = require('./dispatch-claim.js');
const { writeJsonAtomicSync } = require('./atomic-write.js');
const { resolveNodePipelineDirs } = require('./node-pipeline-dirs.js');
const { REGISTRY_MAX_HELD_IDS } = require('./node-pull-entry.js');
const nodeRefreshPending = require('./wiki-index/node-refresh-pending.js');

// A claim request carries the node's held task ids (src/node-pull-entry.js heldTaskIds, up to MAX_HELD_IDS of them), which is far over a heartbeat's size.
const MAX_BODY_BYTES = 128 * 1024;
const MAX_HELD_ID_LENGTH = 300;
// The claim body is sized for REGISTRY_MAX_HELD_IDS ids of at most MAX_HELD_ID_LENGTH characters each, plus 16 KiB of JSON around them. Only the claim route uses it.
const CLAIM_MAX_BODY_BYTES = REGISTRY_MAX_HELD_IDS * (MAX_HELD_ID_LENGTH + 3) + 16 * 1024;
const MAX_INFLIGHT_IDS = 200;   // the ids a node has in flight and the ids it ended as blocked (src/node-pull-entry.js inFlightTaskIds, blockedTaskIds)
const MAX_BLOCKED_IDS = 200;
const RETRY_AFTER_SEC = 60;
// A claim that finds the dispatch queue lock busy is tried again inside the same request: CLAIM_LOCK_ATTEMPTS tries in all, CLAIM_LOCK_WAIT_MS apart.
// Worst case: 3 waits of 300 ms, 900 ms in all, well under the node's 30 s limit. Still busy: the idle answer with CLAIM_LOCK_RETRY_AFTER_SEC.
const CLAIM_LOCK_ATTEMPTS = 4;
const CLAIM_LOCK_WAIT_MS = 300;
const CLAIM_LOCK_RETRY_AFTER_SEC = 5;
const EVENTS = ['drafted', 'reviewed', 'applied', 'merged', 'blocked', 'failed'];
// Node events: about a machine, not a lease, so they carry no taskId and never reach the lease ledger.
const NODE_EVENTS = ['shutting-down'];

function normalizeIp(ip) {
  return String(ip || '').replace(/^::ffff:/, '');
}

function bearer(header) {
  const m = /^Bearer (\S+)$/.exec(String(header || ''));
  return m ? m[1] : '';
}

function send(res, status, body, extraHeaders = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), ...extraHeaders });
  res.end(text);
}

// Every /claim and heartbeat reply names the registry's held-id cap, so a node knows how many ids it may send.
const withMaxHeldIds = (body) => ({ ...body, maxHeldIds: REGISTRY_MAX_HELD_IDS });

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (c) => {
      if (tooLarge) return;
      size += c.length;
      if (size > limit) { tooLarge = true; reject(Object.assign(new Error('body too large'), { status: 400 })); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// AGENT_MANAGER_NODE_PIPELINE_DIRS is a comma-separated list of pipeline directories; blanks and empty entries are dropped.
function parsePipelineDirs(value) {
  return String(value || '').split(',').map((d) => d.trim()).filter((d) => d.length > 0);
}

// After a release, drops the leasedTo stamp that claimNext wrote on the task record, so the pool sees the task as unleased again.
// Only the first record found is touched, and only when leasedTo names the releasing node. Best effort: the ledger row is the truth,
// so a missing record or a failed write is swallowed and never fails the release. No other field is changed.
function clearLeasedTo(taskId, nodeId, pipelineDirs) {
  for (const pipelineDir of pipelineDirs) {
    const file = findRecordFile(pipelineDir, taskId);
    if (!file) continue;
    try {
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!record || typeof record !== 'object' || record.leasedTo !== nodeId) return;
      const { leasedTo, ...rest } = record;
      writeJsonAtomicSync(file, rest);
    } catch (e) { console.error(`settle: clearing leasedTo on ${taskId} failed`, e); }
    return;
  }
}

// The task records for the orphan check: every *.json under <pipelineDir>/queue, in the folders of queue other than done and worklogs, and one level below
// drafting (queue/drafting/<lane>/). Nothing outside queue is opened. One file is read at a time, so a heartbeat is answered between two reads. Only a file whose
// text names leasedTo is parsed, and only { id, taskId, leasedTo } of it is kept. A missing queue folder is skipped in silence; an unreadable or unparseable file is
// logged with its path and skipped.
async function readPipelineTasks(pipelineDirs, readText = (file) => fs.promises.readFile(file, 'utf8')) {
  const listDir = async (dir) => {
    try { return await fs.promises.readdir(dir, { withFileTypes: true }); } catch (e) { if (e.code !== 'ENOENT') console.error(`settle: cannot read ${dir}`, e); return []; }
  };
  const jsonIn = (dir, entries) => entries.filter((ent) => ent.isFile() && ent.name.endsWith('.json')).map((ent) => path.join(dir, ent.name));
  const files = [];
  for (const pipelineDir of pipelineDirs) {
    const queue = path.join(pipelineDir, 'queue');
    for (const ent of await listDir(queue)) {
      if (!ent.isDirectory() || ent.name === 'done' || ent.name === 'worklogs') continue;
      const folder = path.join(queue, ent.name);
      if (ent.name !== 'drafting') { files.push(...jsonIn(folder, await listDir(folder))); continue; }
      for (const lane of await listDir(folder)) {
        if (!lane.isDirectory()) continue;
        const laneDir = path.join(folder, lane.name);
        files.push(...jsonIn(laneDir, await listDir(laneDir)));
      }
    }
  }
  const tasks = [];
  for (const file of files) {
    let text;
    try { text = await readText(file); } catch (e) { console.error(`settle: cannot read ${file}`, e); continue; }
    if (!text.includes('leasedTo')) continue;
    try {
      const rec = JSON.parse(text);
      if (rec && typeof rec === 'object' && rec.leasedTo != null) tasks.push({ id: rec.id, taskId: rec.taskId, leasedTo: rec.leasedTo });
    } catch (e) { console.error(`settle: cannot read ${file}`, e); }
  }
  return tasks;
}

// The idle skip line (src/node-registry-server.js): one line per idle claim that looked at unusable entries. N is the entries looked at (every one of them was unusable,
// since the claim lent nothing); each reason gets its count and the first 5 task ids that hit it.
function idleSkipLine(skipped) {
  const counts = new Map();
  const samples = new Map();
  for (const { taskId, reason } of skipped) {
    counts.set(reason, (counts.get(reason) || 0) + 1);
    const ids = samples.get(reason) || [];
    if (ids.length < 5) ids.push(taskId);
    samples.set(reason, ids);
  }
  const skippedPart = [...counts].map(([reason, n]) => `${reason}=${n}`).join(' ');
  const samplePart = [...samples].map(([reason, ids]) => `${reason}=${ids.join(',')}`).join(' ');
  return `dispatch idle: looked at ${skipped.length} entries; skipped: ${skippedPart}; sample: ${samplePart}`;
}

// A claim that finds the dispatch queue lock held throws 'dispatch queue lock busy' (src/dispatch-claim.js acquireLock).
function isBusyLock(err) {
  return Boolean(err) && typeof err.message === 'string' && err.message.startsWith('dispatch queue lock busy');
}

// One line for a request the catch-all answers 500 to: route, node id, error message, first stack frame. No token, header or body. A failed write is swallowed.
function logRequestFailure(req, nodeId, err) {
  try {
    const route = String(req.url || '').split('?')[0];
    const message = err && err.message ? err.message : String(err);
    const frame = err && typeof err.stack === 'string' ? (err.stack.split('\n')[1] || '').trim() : '';
    console.error(`node-registry: ${req.method} ${route} node=${nodeId || '-'} failed: ${message}${frame ? ` at ${frame}` : ''}`);
  } catch (_) { /* the 500 is sent either way */ }
}

function createServer({
  env = process.env,
  now = () => Date.now(),
  sweep = sweepStale,
  claimNext: claim = claimNext,
  // claimNamed (src/node-claim.js) lends one named task or null; read at call time so a build without it answers named pulls "not lendable".
  claimNamed: claimNamedOpt,
  recordEvent,
  recordNodeEvent,
  returnLease: release = returnLease,
  leaseFor: lookupLease = leaseFor,
  hasLiveDispatchClaim: hasLiveClaim = hasLiveDispatchClaim,
  dispatchRelease: releaseEntry = dispatchRelease,
  releaseUnheldNodeClaims: releaseUnheld = releaseUnheldNodeClaims,
  applyNodeBlock: blockOnWok = applyNodeBlock,
  pipelineDirs: pipelineDirsOpt = [],
  settleAskNode: settleAskNodeOpt,
  settleExpired: settleExpiredFn = settleExpired,
  notify: sendNotice = notify,
  logIdle = (line) => console.error(line),
} = {}) {
  const settleAskNode = settleAskNodeOpt ?? makeAskNode({env});
  // pipelineDirs is an array or a function returning one. A function is called at the start of every claim and settle pass and its answer replaces the
  // contents of the one array the rest of this server reads, so a project added to projects.json is served without a restart (src/node-pipeline-dirs.js).
  const pipelineDirs = Array.isArray(pipelineDirsOpt) ? pipelineDirsOpt : [];
  const refreshPipelineDirs = () => {
    if (typeof pipelineDirsOpt !== 'function') return;
    try { const next = pipelineDirsOpt(); if (Array.isArray(next)) pipelineDirs.splice(0, pipelineDirs.length, ...next); } catch (e) { console.error(`node-registry: cannot resolve the pipeline list, keeping the last one: ${e.message}`); }
  };
  refreshPipelineDirs();
  // One summary notice per behind episode and one on recovery. Never throws; a failed send is retried by the next heartbeat (nothing is marked).
  const codeNotice = async (rec) => {
    try {
      const stamp = rec.behindSince;
      const short = (sha) => String(sha || 'unknown').slice(0, 8);
      if (stamp) {
        const minutes = behindTooLong(stamp, now(), env);
        if (minutes === null || rec.behindNotified === stamp) return;
        await sendNotice({ level: 'summary', key: `node-behind:${rec.id}:${stamp}`, title: `${rec.id} is behind wok's code`, text: `${rec.id} runs ${short(rec.codeSha)} while wok published ${short(publishedSha(env))}, for ${minutes} minutes.` }, { env, now });
        markBehindNotified(rec.id, stamp, env);
      } else if (rec.previousBehindSince && rec.behindNotified === rec.previousBehindSince) {
        await sendNotice({ level: 'summary', key: `node-behind-recovered:${rec.id}:${rec.previousBehindSince}`, title: `${rec.id} caught up with wok's code`, text: `${rec.id} runs ${short(rec.codeSha)} again, the sha wok published.` }, { env, now });
        markBehindNotified(rec.id, null, env);
      }
    } catch (e) { console.error(`notify: behind notice for ${rec && rec.id} failed`, e); }
  };
  // The same, for the skills checkout (skillsBehindSince / skillsBehindNotified).
  const skillsNotice = async (rec) => {
    try {
      const stamp = rec.skillsBehindSince;
      const short = (sha) => String(sha || 'unknown').slice(0, 8);
      if (stamp) {
        const minutes = behindTooLong(stamp, now(), env);
        if (minutes === null || rec.skillsBehindNotified === stamp) return;
        await sendNotice({ level: 'summary', key: `node-skills-behind:${rec.id}:${stamp}`, title: `${rec.id} is behind the skills repo`, text: `${rec.id} has skills ${short(rec.skillsSha)} while ${short(readSkillsSha(env))} was pushed, for ${minutes} minutes.` }, { env, now });
        markBehindNotified(rec.id, stamp, env, 'skillsBehindNotified');
      } else if (rec.previousSkillsBehindSince && rec.skillsBehindNotified === rec.previousSkillsBehindSince) {
        await sendNotice({ level: 'summary', key: `node-skills-recovered:${rec.id}:${rec.previousSkillsBehindSince}`, title: `${rec.id} caught up with the skills repo`, text: `${rec.id} has skills ${short(rec.skillsSha)} again, the sha pushed last.` }, { env, now });
        markBehindNotified(rec.id, null, env, 'skillsBehindNotified');
      }
    } catch (e) { console.error(`notify: skills behind notice for ${rec && rec.id} failed`, e); }
  };
  const sendBehindNotices = async (rec) => { await codeNotice(rec); await skillsNotice(rec); };
  // Clean-shutdown announcements (POST /event {event: 'shutting-down'}), by node id. Kept until that node is heard from again (heartbeat or claim).
  const nodeShutdowns = new Map();
  const shutdownField = () => {
    const latest = [...nodeShutdowns.values()].sort((a, b) => String(b.at).localeCompare(String(a.at)))[0];
    return latest ? { shuttingDown: { id: latest.id, at: latest.at } } : {};
  };
  const handleHeartbeat = async (res, payload) => {
    let rec;
    try {
      rec = recordHeartbeat(payload, env, now());
    } catch (e) {
      return send(res, 400, { ok: false, error: e.message });
    }
    nodeShutdowns.delete(payload.id);
    // Wiki refresh carry: a repo the node reports as refreshed is acknowledged only while it is still pending on that node (that is the set of known repos for it).
    // Unknown names are dropped with one stderr line. Any failure here is one stderr line and never changes the reply.
    let wikiField = {};
    try {
      const pendingNow = nodeRefreshPending.pendingFor(payload.id, env);
      const reported = Array.isArray(payload.wikiRefreshed) ? payload.wikiRefreshed.filter((r) => typeof r === 'string') : [];
      const known = reported.filter((r) => pendingNow.includes(r));
      const unknown = reported.filter((r) => !known.includes(r));
      if (unknown.length) console.error(`node-registry: ${payload.id} reported a wiki refresh for repos not pending on it, not acknowledged: ${unknown.join(', ').slice(0, 300)}`);
      if (known.length) nodeRefreshPending.acknowledge(payload.id, known, env);
      const wikiPending = nodeRefreshPending.pendingFor(payload.id, env);
      if (wikiPending.length) wikiField = { wikiRefresh: wikiPending };
    } catch (e) {
      console.error(`node-registry: wiki refresh for ${payload.id} failed: ${String((e && e.message) || e).slice(0, 200)}`);
    }
    await sendBehindNotices(rec);
    try {
      await sweep(env, now());
    } catch (e) { console.error('sweep: stale-node sweep failed', e); }
    // A node on the dispatch queue reports its in-flight and blocked tasks with every heartbeat: stale claims for tasks it no longer holds are given back (and a blocked one also leaves a 'node-blocked <node>' entry on wok's record). Never throws; each failed step is logged.
    if (dispatchNodes().includes(payload.id)) {
      const cleanIds = (list, limit) => (Array.isArray(list) ? list.filter((id) => typeof id === 'string' && id.length > 0 && id.length <= MAX_HELD_ID_LENGTH).slice(0, limit) : []);
      const inflight = cleanIds(payload.inFlight, MAX_INFLIGHT_IDS);
      const blocked = cleanIds(payload.blocked, MAX_BLOCKED_IDS);
      try {
        const released = releaseUnheld(payload.id, inflight, { env, now: now() });
        for (const taskId of released) {
          if (!blocked.includes(taskId)) clearLeasedTo(taskId, payload.id, pipelineDirs);
        }
        // A task lent moments ago can still be listed for the old copy the node sets aside on arrival. Only an id that carries no new detail is passed over, and only for 10 minutes.
        const justLent = new Set(listLeases(env).filter((l) => l && l.state === 'lent' && l.nodeId === payload.id && now() - Date.parse(l.leasedAt) < 600000).map((l) => l.taskId));
        for (const taskId of blocked) {
          const detailEntry = Array.isArray(payload.blockedDetails) ? payload.blockedDetails.find((d) => d && d.id === taskId) : undefined;
          if (!detailEntry && justLent.has(taskId)) continue;
          const reason = (detailEntry && detailEntry.blockedReason) ? detailEntry.blockedReason : 'blocked on the node';
          const detail = detailEntry ? { priorPartialDiff: detailEntry.priorPartialDiff, agenticContinuationNote: detailEntry.agenticContinuationNote, agenticContinuationCount: detailEntry.agenticContinuationCount, isAgenticContinuation: detailEntry.isAgenticContinuation } : undefined;
          blockOnWok({ pipelineDirs, taskId, nodeId: payload.id, reason, ...(detail ? { detail } : {}) });
        }
      } catch (e) { console.error(`node-registry: reconcile of ${payload.id} claims failed: ${e.message}`); }
    }
    const pause = readPause('global', env, now());
    // concurrencyCap: the node's cap from its record, so its lane feed holds carries to one lane each, up to it (escalation lanes, owner 2026-12-09).
    return send(res, 200, withMaxHeldIds({ ok: true, globalPause: pause !== null && pause.source !== 'wok', serverTime: new Date(now()).toISOString(), concurrencyCap: Number.isInteger(rec.concurrencyCap) ? rec.concurrencyCap : null, skillsSha: readSkillsSha(env), ...shutdownField(), ...wikiField }));
  };

  const handleSkillsSha = async (res, payload) => {
    let entry;
    try {
      entry = recordSkillsSha(payload.sha, payload.id, env, now());
    } catch (e) {
      return send(res, 400, { ok: false, error: e.message });
    }
    return send(res, 200, { ok: true, ...entry });
  };

  // A pass that is still reading the task files blocks the next orphan read (orphanReading), so the reads never stack.
  let orphanReading = false;
  // One settle step, run by the armSettle timer (via 'timer') and by handleClaim (via 'claim'). It never throws: each failed step is logged and counted.
  const onDue = () => { requestSettlePass('timer'); };
  const runSettlePass = async (via) => {
    refreshPipelineDirs();
    const counts = { settled: 0, reclaimed: 0, renewed: 0, failed: 0 };
    let settled = null;
    try {
      settled = await settleExpiredFn({ askNode: settleAskNode, pipelineDirs, now: now(), env });
      const released = settled.released || [];
      const blocked = settled.blocked || [];
      counts.renewed = settled.renewed.length;
      counts.reclaimed = released.length;
      const failedIds = new Set(settled.failed || []);
      counts.failed += failedIds.size;
      counts.settled = settled.merged.length + settled.renewed.length + released.filter((r) => !failedIds.has(r.taskId)).length + blocked.length;
      for (const row of [...settled.merged, ...blocked, ...released]) disarmSettle(row.taskId);
      for (const row of settled.renewed) armSettle(row.taskId, Date.parse(row.expiresAt), onDue);
    } catch (e) {
      counts.failed += 1;
      console.error('settle: settleExpired failed', e);
    }
    try {
      const stale = await releaseStaleLeasedToAsync({ pipelineDirs, env });
      for (const f of stale.failed || []) {
        counts.failed += 1;
        console.error(`settle: stale leasedTo release failed file=${f.file}: ${f.reason}`);
      }
    } catch (e) {
      counts.failed += 1;
      console.error('settle: releaseStaleLeasedTo failed', e);
    }
    if (settled && (settled.released || []).length && pipelineDirs.length) {
      try {
        const seen = new Set((settled.released || []).map((r) => r.taskId));
        for (const row of reclaimExpired({ pipelineDirs, now: now(), env })) {
          if (seen.has(row.taskId)) continue;
          seen.add(row.taskId);
          counts.reclaimed += 1;
        }
      } catch (e) {
        counts.failed += 1;
        console.error('settle: reclaimExpired failed', e);
      }
    }
    // The orphan report reads every task record of every pipeline (about 33,000 files on wok, 20,000 of them in agent-manager's done/) and only logs. On the claim
    // path it held each claim for ~65 s on wok's loaded disk (2026-12-10), past the node's 30 s bound, while wok still lent the task: three carries ended up leased to
    // a node that never received them. It runs on the settle timer only; a claim reads no task files for it.
    if (via !== 'claim' && !orphanReading) try {
      orphanReading = true;
      for (const o of withoutLiveDispatchClaims(findOrphanedLeasedTo(await readPipelineTasks(pipelineDirs), listLeases(env)), { env })) {
        console.log(`settle: orphan leasedTo taskId=${o.taskId} node=${o.node}`);
      }
    } catch (e) {
      counts.failed += 1;
      console.error('settle: orphan check failed', e);
    } finally { orphanReading = false; }
    console.log(`settle: settled=${counts.settled} reclaimed=${counts.reclaimed} renewed=${counts.renewed} failed=${counts.failed} via=${via}`);
    return counts;
  };
  // Single-flight guard: a trigger during a running pass sets rerunRequested instead of starting another pass; the loop runs one more pass per flagged round and inFlight is released in finally.
  let inFlight = null;
  let rerunRequested = false;
  const requestSettlePass = (via) => {
    if (inFlight) { rerunRequested = true; return inFlight; }
    inFlight = (async () => {
      try {
        do {
          rerunRequested = false;
          await runSettlePass(via);
        } while (rerunRequested);
      } catch (e) {
        console.error('settle: pass failed', e);
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  };
  // Arms a settle timer for every lease already 'lent' in the ledger. Called once at startup.
  const armExistingLeases = () => {
    for (const lease of listLeases(env)) {
      if (lease && lease.state === 'lent') armSettle(lease.taskId, Date.parse(lease.expiresAt), onDue);
    }
  };

  // AGENT_MANAGER_NODE_DISPATCH (comma separated node ids, read from the registry's env on every call): a node listed there is served from the dispatch queue (src/node-claim.js dispatchQueue mode), the others as before.
  const dispatchNodes = () => String(env.AGENT_MANAGER_NODE_DISPATCH || '').split(',').map((id) => id.trim()).filter(Boolean);

  const handleClaim = async (res, payload, registered) => {
    try {
      return await answerClaim(res, payload, registered);
    } finally {
      // after the answer, never awaited; a node whose pause idles its claim starts no pass
      if (dispatchNodes().includes(payload.id) && !(registered && pauseHoldsNodeWork(registered))) {
        requestSettlePass('claim').catch((e) => console.error('settle: claim pass failed', e));
      }
    }
  };

  const answerClaim = async (res, payload, registered) => {
    // payload.task names the one task the node wants. Malformed: 400 before any claim function runs.
    const named = payload.task !== undefined && payload.task !== null;
    if (named && (typeof payload.task !== 'string' || payload.task.length === 0 || payload.task.length > MAX_HELD_ID_LENGTH)) {
      return send(res, 400, { ok: false, error: `task must be a non-empty string of at most ${MAX_HELD_ID_LENGTH} characters` });
    }
    refreshPipelineDirs();
    nodeShutdowns.delete(payload.id);
    const notLendable = (reason) => send(res, 200, withMaxHeldIds({ ok: true, task: null, reason, retryAfterSec: RETRY_AFTER_SEC, ...shutdownField() }));
    const idle = () => send(res, 200, withMaxHeldIds({ ok: true, task: null, retryAfterSec: RETRY_AFTER_SEC, ...shutdownField() }));
    // The unusable queue entries this claim looked at (src/node-claim.js skipped). A claim that ends idle with some writes one line for them; a logger failure is logged and the idle answer still goes out.
    const skipped = [];
    const logIdleSkips = (list) => {
      try { logIdle(idleSkipLine(list)); } catch (e) { console.error(`node-registry: cannot write the idle skip line for ${payload.id}`, e); }
    };
    // a node paused by site-traffic only keeps its cloud lanes working, so it is still lent work (src/node-registry.js pauseHoldsNodeWork); any other pause idles it
    if (registered && pauseHoldsNodeWork(registered)) return idle();
    // A lease-mode claim waits for the pass: claimNext expires an overdue lease itself, so the node must have been asked first. A node on the dispatch queue has no lease
    // rows (src/node-claim.js claimFromDispatchQueue): its claim is answered from the current state and the pass runs after the answer (handleClaim).
    if (!dispatchNodes().includes(payload.id)) await requestSettlePass('claim');
    // A node on the dispatch queue says what it has in flight and what it ended as blocked: its claims for any other task are given back (a blocked one also leaves a 'node-blocked <node>' entry on wok's record).
    if (dispatchNodes().includes(payload.id) && Array.isArray(payload.inflight)) {
      const cleanIds = (list, limit) => (Array.isArray(list) ? list.filter((id) => typeof id === 'string' && id.length > 0 && id.length <= MAX_HELD_ID_LENGTH).slice(0, limit) : []);
      const inflight = cleanIds(payload.inflight, MAX_INFLIGHT_IDS);
      const blocked = cleanIds(payload.blocked, MAX_BLOCKED_IDS);
      try {
        for (const taskId of releaseUnheld(payload.id, inflight, { env, now: now() })) {
          if (blocked.includes(taskId)) {
            const detailEntry = Array.isArray(payload.blockedDetails) ? payload.blockedDetails.find((d) => d && d.id === taskId) : undefined;
            const reason = (detailEntry && detailEntry.blockedReason) ? detailEntry.blockedReason : 'blocked on the node';
            const detail = detailEntry ? { priorPartialDiff: detailEntry.priorPartialDiff, agenticContinuationNote: detailEntry.agenticContinuationNote, agenticContinuationCount: detailEntry.agenticContinuationCount, isAgenticContinuation: detailEntry.isAgenticContinuation } : undefined;
            blockOnWok({ pipelineDirs, taskId, nodeId: payload.id, reason, ...(detail ? { detail } : {}) });
          } else clearLeasedTo(taskId, payload.id, pipelineDirs);
        }
      } catch (e) { console.error(`node-registry: reconcile of ${payload.id} claims failed: ${e.message}`); }
    }
    // The node's connection can close while a lease-mode claim waits for the settle pass above (grimm gives a claim up after 30 s, 2026-12-10: three tasks were lent to a node that never got them
    // and sat on a one-hour lease). Nothing is lent to a client that is no longer there; the next claim asks again.
    if (res.destroyed || !res.socket || res.socket.destroyed) {
      console.error(`node-registry: ${payload.id} closed its claim connection before the answer; nothing was lent`);
      return;
    }
    const claimIds = (list, limit) => (Array.isArray(list) ? list.filter((id) => typeof id === 'string' && id.length > 0 && id.length <= MAX_HELD_ID_LENGTH).slice(0, limit) : []);
    const held = claimIds(payload.held, REGISTRY_MAX_HELD_IDS);
    const inflight = claimIds(payload.inflight, MAX_INFLIGHT_IDS); // a stamped task in this list is not lent again (src/node-claim.js)
    // A busy dispatch queue lock is retried inside this request (CLAIM_LOCK_ATTEMPTS tries, CLAIM_LOCK_WAIT_MS apart); still busy, the node gets the idle answer with retryAfterSec 5.
    // Any other error reaches the catch-all (500, one log line).
    let result = null;
    const claimNamedFn = claimNamedOpt !== undefined ? claimNamedOpt : require('./node-claim.js').claimNamed;
    if (named && typeof claimNamedFn !== 'function') {
      console.error(`node-registry: ${payload.id} pulled task ${payload.task} but claimNamed is not available; nothing was lent`);
      return notLendable('named-claim-unavailable');
    }
    for (let attempt = 1; ; attempt += 1) {
      skipped.length = 0;
      try {
        result = (named ? claimNamedFn : claim)({ ...(named ? { taskId: payload.task } : {}), nodeId: payload.id, claimant: payload.id, classes: payload.classes, pipelineDirs, env, now: now(), requireRemote: true, held, inflight, skipped, ...(dispatchNodes().includes(payload.id) ? { dispatchQueue: true, offerStamped: Array.isArray(payload.inflight) } : {}) });
        break;
      } catch (e) {
        if (!isBusyLock(e)) throw e;
        if (attempt >= CLAIM_LOCK_ATTEMPTS) return send(res, 200, withMaxHeldIds({ ok: true, task: null, retryAfterSec: CLAIM_LOCK_RETRY_AFTER_SEC, ...shutdownField() }));
        await new Promise((resolve) => setTimeout(resolve, CLAIM_LOCK_WAIT_MS));
      }
    }
    if (!result || !result.task) {
      if (named) return notLendable(result && result.reason ? result.reason : 'named-claim-unavailable');
      if (skipped.length > 0) logIdleSkips(skipped);
      return idle();
    }
    if (result.lease && result.lease.state === 'lent') armSettle(result.lease.taskId, Date.parse(result.lease.expiresAt), onDue);
    return send(res, 200, withMaxHeldIds({ ok: true, task: result.task, lease: result.lease, repo: result.repo, ...shutdownField() }));
  };

  const handleEvent = async (res, payload) => {
    // Task events first, unchanged, so a task event can never be taken for a node event.
    if (!EVENTS.includes(payload.event) && NODE_EVENTS.includes(payload.event)) {
      const entry = { id: payload.id, event: payload.event, at: new Date(now()).toISOString() };
      nodeShutdowns.set(payload.id, entry);
      if (typeof recordNodeEvent === 'function') {
        try { await recordNodeEvent(entry); } catch (e) { console.error(`node-registry: recording ${payload.event} of ${payload.id} failed: ${e.message}`); }
      }
      return send(res, 200, { ok: true });
    }
    if (!EVENTS.includes(payload.event)) return send(res, 400, { ok: false, error: `event must be one of ${[...EVENTS, ...NODE_EVENTS].join(', ')}` });
    if (typeof payload.taskId !== 'string' || !payload.taskId) return send(res, 400, { ok: false, error: 'taskId required' });
    if (typeof recordEvent !== 'function') return send(res, 503, { ok: false, error: 'events unavailable' });
    await recordEvent({ id: payload.id, taskId: payload.taskId, event: payload.event });
    if (payload.event === 'merged') disarmSettle(payload.taskId);
    return send(res, 200, { ok: true });
  };

  const handleRelease = async (res, payload) => {
    if (typeof payload.taskId !== 'string' || !payload.taskId) return send(res, 400, { ok: false, error: 'taskId required' });
    const lease = lookupLease(payload.taskId, env);
    // A task claimed from the dispatch queue has no lease row: the node's hand-back gives the queue entry back (and clears wok's leasedTo stamp) while its claim is live.
    if (!lease && hasLiveClaim(payload.taskId, payload.id, { env, now: now() })) {
      releaseEntry(payload.taskId, payload.id, { env, now: now() });
      clearLeasedTo(payload.taskId, payload.id, pipelineDirs);
      return send(res, 200, { ok: true });
    }
    if (!lease || lease.nodeId !== payload.id) return send(res, 409, { ok: false, error: 'lease is not held by this node' });
    const returned = release(payload.taskId, { env });
    if (!returned) return send(res, 409, { ok: false, error: 'no lent lease for this task' });
    disarmSettle(payload.taskId);
    clearLeasedTo(payload.taskId, lease.nodeId, pipelineDirs);
    return send(res, 200, { ok: true });
  };

  const routes = {
    '/heartbeat': handleHeartbeat,
    '/claim': handleClaim,
    '/event': handleEvent,
    '/release': handleRelease,
    '/skills-sha': handleSkillsSha,
  };

  const server = http.createServer(async (req, res) => {
    let nodeId = '';
    try {
      const url = String(req.url || '').split('?')[0];
      const route = Object.prototype.hasOwnProperty.call(routes, url) ? routes[url] : null;
      if (!route) return send(res, 404, { ok: false, error: 'not found' });
      if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'POST only' });

      let payload;
      try {
        payload = JSON.parse(await readBody(req, url === '/claim' ? CLAIM_MAX_BODY_BYTES : MAX_BODY_BYTES));
      } catch (e) {
        // Answer first, then drop the connection, so an oversized upload gets its 400 and is not read to the end.
        if (e.status) res.once('finish', () => req.destroy());
        return send(res, 400, { ok: false, error: e.status ? e.message : 'body must be JSON' }, e.status ? { Connection: 'close' } : {});
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return send(res, 400, { ok: false, error: 'body must be a JSON object' });

      if (!verifyToken(payload.id, bearer(req.headers.authorization), env)) return send(res, 401, { ok: false, error: 'bad or missing token' });
      nodeId = payload.id;
      const registered = loadNodes(env)[payload.id];
      if (registered && registered.address && normalizeIp(req.socket.remoteAddress) !== registered.address) {
        return send(res, 403, { ok: false, error: 'request does not come from the registered address' });
      }

      return await route(res, payload, registered);
    } catch (e) {
      logRequestFailure(req, nodeId, e);
      return send(res, 500, { ok: false, error: 'internal error' });
    }
  });
  server.armExistingLeases = armExistingLeases;
  // Test seam: resolves when no settle pass is running.
  server.settleIdle = () => inFlight || Promise.resolve();
  return server;
}

// Binds the intake and survives an address that is not assigned yet (a LAN address handed out by DHCP after boot). EADDRNOTAVAIL: one wait line, then a
// one-shot retry every 5 s with no upper bound. Any other error logs and exits 1, as before. Defaults are the real log, exit and timer; tests inject fakes.
function listenWithRetry(server, port, host, { log = (m) => process.stdout.write(m + '\n'), exit = (code) => process.exit(code), setTimer = setTimeout, retryMs = 5000 } = {}) {
  let waiting = false;
  server.on('listening', () => { log(`node registry intake listening on ${host}:${port}`); });
  server.on('error', (err) => {
    if (err && err.code === 'EADDRNOTAVAIL') {
      if (!waiting) { waiting = true; log(`waiting for ${host} to be assigned`); }
      // poll-ok: the kernel sends no event when DHCP assigns an address, so one failed bind() is retried every 5 s; the timer is re-armed only from this failure and stops once bound
      setTimer(() => server.listen(port, host), retryMs);
      return;
    }
    log(`node registry intake cannot listen on ${host}:${port}: ${err && err.message}`);
    exit(1);
  });
  server.listen(port, host);
}

if (require.main === module) {
  const host = String(process.env.AGENT_MANAGER_NODES_BIND || '').trim() || '127.0.0.1';
  const port = Number(process.env.AGENT_MANAGER_NODES_PORT) || 7471;
  // The standalone service records node events on the lease ledger and claims from the pipelines named in AGENT_MANAGER_NODE_PIPELINE_DIRS.
  const server = createServer({
    recordEvent: (e) => require('./lease-ledger.js').recordEvent(e.taskId, e.event),
    pipelineDirs: () => resolveNodePipelineDirs({ env: process.env }), // `all` and the deny list: src/node-pipeline-dirs.js; read again on every claim
  });
  server.armExistingLeases();
  listenWithRetry(server, port, host);
}

module.exports = { createServer, normalizeIp, bearer, parsePipelineDirs, listenWithRetry, readPipelineTasks, MAX_BODY_BYTES };
