'use strict';

// Node heartbeat client: run on every machine (grimm, and wok itself) to tell wok's node registry the machine is alive, and to pick up a global pause from wok
// (multi-node plan, piece 2d). One run = build the payload, POST it to the registry intake (src/node-registry-server.js), apply the reply, print one JSON line.
//
// Settings (environment):
//   AGENT_MANAGER_NODE_ID          this machine's registered id (required)
//   AGENT_MANAGER_NODE_URL         the intake URL, e.g. http://192.168.40.11:7471/heartbeat (required). It is the registry INTAKE, not the dashboard: the dashboard's
//                                  LAN gate would need the shared secret that unlocks every write endpoint, the intake needs only this node's own token.
//   AGENT_MANAGER_NODE_TOKEN_FILE  a file holding this node's token (required). The token is never read from the environment, never logged and never in a repo.
//   AGENT_MANAGER_NODE_ADDRESS     optional, the address to report (the intake also checks the address the request really came from)
//   AGENT_MANAGER_NODE_TIMEOUT_MS  POST timeout, default 5000
//
// Skills (owner 2026-12-09, Q14): with AGENT_MANAGER_SKILLS_DIR set (this machine's checkout of the skills repo) the payload carries skillsSha, its HEAD; with
// AGENT_MANAGER_SKILLS_PULL exactly 'on' too, a reply whose skillsSha differs from that HEAD runs git pull --ff-only there once (skillsAfterHeartbeat), and the next
// heartbeat reports the sha it then has. No polling of GitHub: the push recorded on wok's registry is the trigger.
//
// Payload {id, address?, state: "up", load (1 minute load average), freeRamGb (MemAvailable from /proc/meminfo, else os.freemem), paused (the node pause marker is
// active), at}. State "off" is not sent from here: a machine that is off sends nothing and goes stale.
//
// The reply {ok, globalPause, serverTime} is applied to this machine's markers (src/worker-switch.js):
//   globalPause true   a global pause with source "wok" and a 3 minute expiry, refreshed by every heartbeat, so it ends by itself if wok stops answering. A global
//                      pause someone set here (any other source) is left exactly as it is.
//   globalPause false  the global pause is cleared ONLY when its source is "wok"; one set by anyone else stays.
// A POST that cannot be made, a non-2xx answer or a reply that is not JSON changes nothing and still exits 0: wok being unreachable must neither pause nor
// unpause this machine (the 3 minute expiry covers it). Missing settings are a usage error (exit 2) so a timer shows the unit as failed.
// --require-reply (default off): exit 1 with one stderr line when the heartbeat is not confirmed (sent:false: wok unreachable or a non-2xx answer). The exit-0 rule above applies only when the flag is absent.

const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');
const http = require('http');
const https = require('https');
const { setPause, clearPause, readPause } = require('./worker-switch.js');
const { countHeldTasks, inFlightTaskIds, blockedTaskIds, planBlockedDetails } = require('./node-pull-entry.js');
const { readLoadedSha } = require('./node-loaded-sha.js');
const { okMarkerFrom, stateFileFrom } = require('./node-pull.js');
const { writeJsonAtomicSync } = require('./atomic-write.js');

const GLOBAL_PAUSE_TTL_MIN = 3;

function config(env = process.env) {
  const timeout = Number(env.AGENT_MANAGER_NODE_TIMEOUT_MS);
  return {
    id: String(env.AGENT_MANAGER_NODE_ID || '').trim(),
    url: String(env.AGENT_MANAGER_NODE_URL || '').trim(),
    tokenFile: String(env.AGENT_MANAGER_NODE_TOKEN_FILE || '').trim(),
    address: String(env.AGENT_MANAGER_NODE_ADDRESS || '').trim(),
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : 5000,
  };
}

function readToken(file) {
  const token = fs.readFileSync(file, 'utf8').trim();
  if (!token) throw new Error('the token file is empty');
  return token;
}

// Available memory in GB: MemAvailable counts reclaimable cache, which os.freemem() does not (a busy Linux machine shows almost no "free" memory).
function freeRamGb(readMeminfo = () => fs.readFileSync('/proc/meminfo', 'utf8'), freemem = os.freemem) {
  let bytes = freemem();
  try {
    const m = /^MemAvailable:\s+(\d+)\s+kB/m.exec(readMeminfo());
    if (m) bytes = Number(m[1]) * 1024;
  } catch (e) { /* no /proc/meminfo: keep os.freemem */ }
  return Math.round((bytes / (1024 * 1024 * 1024)) * 100) / 100;
}

// HEAD sha of the agent-manager checkout at dir: 40 lowercase hex, or null for ANY failure (no git, not a repo, unexpected output).
function readCodeSha(dir, deps = {}) {
  try {
    const d = dir || (deps && deps.codeDir) || path.resolve(__dirname, '..');
    const execGit = (deps && deps.execGit) || ((args) => childProcess.execFileSync('git', args, { timeout: 3000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    const out = String(execGit(['-C', d, 'rev-parse', 'HEAD'])).replace(/\r?\n$/, '');
    return /^[0-9a-f]{40}$/.test(out) ? out : null;
  } catch (e) {
    return null;
  }
}

// The pull state the node-pull daemon wrote to pull.stateFile (src/node-pull.js writePullState): state, since and lastFailureReason, sent as pullState, pullSince and pullReason.
// Synchronous and never throws: an unset key, a missing file or corrupt JSON gives 'unknown' for all three.
function pullStateFields(env = process.env) {
  const unknown = { pullState: 'unknown', pullSince: 'unknown', pullReason: 'unknown' };
  try {
    const file = stateFileFrom(env);
    if (!file) return unknown;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return unknown;
    const pick = (v) => (v === undefined ? 'unknown' : v);
    return { pullState: pick(parsed.state), pullSince: pick(parsed.since), pullReason: pick(parsed.lastFailureReason) };
  } catch (e) {
    return unknown;
  }
}

// Repos this node refreshed (the clean copy pulled, src/node-heartbeat.js wikiRefreshAfterHeartbeat) and that the next POST reports as wikiRefreshed. Cleared only after a 2xx answer.
let wikiRefreshedSaved = [];
function buildPayload(cfg, env = process.env, now = Date.now(), deps = {}) {
  let codeSha = null;
  try { codeSha = readCodeSha(deps.codeDir, deps); } catch (e) { codeSha = null; }
  // What the running units loaded (src/node-loaded-sha.js). The unit-start writer records it under <AGENT_MANAGER_PIPELINE_DIR>/instances, so read the same
  // place; a directory the caller names (deps.instancesDir or deps.pipelineDir, tests) wins. Report-only: any failure leaves it null.
  let loadedSha = null;
  try {
    const loadedPipelineDir = String(env.AGENT_MANAGER_PIPELINE_DIR || '').trim();
    loadedSha = readLoadedSha(loadedPipelineDir && !deps.instancesDir && !deps.pipelineDir ? { ...deps, pipelineDir: loadedPipelineDir } : deps);
  } catch (e) { loadedSha = null; }
  // Per-tick scan cost: countHeldTasks walks the pipeline queue directories.
  // A failure here is report-only and must not break the heartbeat post.
  let held_total = null, held_counted = null, duplicates_ignored = null;
  try {
    const pipelineDir = String(env.AGENT_MANAGER_PIPELINE_DIR || '').trim();
    const nodeId = String(cfg.id || '').trim();
    if (pipelineDir && nodeId) {
      const result = countHeldTasks(pipelineDir, nodeId);
      held_total = result.held_total;
      held_counted = result.held_counted;
      duplicates_ignored = result.duplicates_ignored;
    }
  } catch (e) { /* report-only: keep counts null */ }
  // Escalation lanes (owner 2026-12-09): a node that feeds its lanes (AGENT_MANAGER_LANE_FEED on) reports the carry pins in flight and the cloud lanes free for one, so the
  // registry can tell wok whether a carry fits (src/node-lane-feed.js escalationCounts). Report-only: anything else, or any failure, sends null.
  let escalation = null;
  if (env.AGENT_MANAGER_LANE_FEED === 'on') {
    try { escalation = (deps.escalationCounts || require('./node-lane-feed.js').escalationCounts)({ env }); } catch (e) { escalation = null; }
    // the plan-limit marker its gateways show (runOnce asks them before the payload is built: deps.planLimit), so wok counts no free lane while it is set
    if (escalation) escalation = { ...escalation, planLimit: deps.planLimit && typeof deps.planLimit === 'object' ? deps.planLimit : null };
  }
  const skillsDir = String(env.AGENT_MANAGER_SKILLS_DIR || '').trim();
  let skillsSha = null;
  if (skillsDir) { try { skillsSha = readCodeSha(skillsDir, deps); } catch (e) { skillsSha = null; } }
  // In-flight and blocked task ids (FF-2): the node's queue of tasks it is working and tasks it ended as blocked. Report-only: any failure leaves them null.
  let inFlight = null, blocked = null;
  try {
    const pipelineDir = String(env.AGENT_MANAGER_PIPELINE_DIR || '').trim();
    if (pipelineDir) {
      inFlight = inFlightTaskIds(pipelineDir);
      blocked = blockedTaskIds(pipelineDir);
    }
  } catch (e) { /* report-only: drop the fields */ }
  const payload = {
    id: cfg.id,
    state: 'up',
    load: Math.round((deps.loadavg || os.loadavg)()[0] * 100) / 100,
    freeRamGb: freeRamGb(deps.readMeminfo, deps.freemem),
    paused: pausesWholeNode(readPause('node', env, now)),
    at: new Date(now).toISOString(),
    codeSha,
    loadedSha,
    held_total,
    held_counted,
    duplicates_ignored,
    escalation,
    skillsSha,
    ...pullStateFields(env),
  };
  // the pause's source (src/worker-switch.js marker.source), only while paused, so wok keeps lending cloud work under a site-traffic pause (src/node-registry.js pauseHoldsNodeWork)
  const nodePause = readPause('node', env, now);
  if (pausesWholeNode(nodePause) && typeof nodePause.source === 'string' && nodePause.source) payload.pauseSource = nodePause.source;
  if (inFlight !== null) payload.inFlight = inFlight;
  if (blocked !== null) payload.blocked = blocked;
  if (blocked !== null && deps.blockedPlan) payload.blockedDetails = deps.blockedPlan.details;
  if (cfg.address) payload.address = cfg.address;
  if (wikiRefreshedSaved.length) payload.wikiRefreshed = wikiRefreshedSaved.slice();
  return payload;
}

// blockedDetails (step 4): the details of the blocked ids, planned by planBlockedDetails (src/node-pull-entry.js) against the ack map, within the registry's body cap
// (MAX_BODY_BYTES in src/node-registry-server.js) less a reserve for the rest of the payload. Null without a pipeline dir.
const BLOCKED_DETAILS_RESERVE_BYTES = 16 * 1024;
function planBlockedForHeartbeat(env, acked) {
  const pipelineDir = String(env.AGENT_MANAGER_PIPELINE_DIR || '').trim();
  if (!pipelineDir) return null;
  const ids = blockedTaskIds(pipelineDir);
  const cap = require('./node-registry-server.js').MAX_BODY_BYTES;
  return { ids, ...planBlockedDetails(pipelineDir, ids, acked, cap - BLOCKED_DETAILS_RESERVE_BYTES) };
}
// The ack map: instances/blocked-details-acked.json under AGENT_MANAGER_PIPELINE_DIR, task id to the mtime ms of the record last sent. Null without a pipeline dir.
function blockedAckPath(env) {
  const pipelineDir = String(env.AGENT_MANAGER_PIPELINE_DIR || '').trim();
  return pipelineDir ? path.join(pipelineDir, 'instances', 'blocked-details-acked.json') : null;
}
// Missing, unreadable or not a JSON object gives {}: the cost is sending the details again.
function readBlockedAck(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (e) {
    return {};
  }
}
// The map after a 200 answer: a still-blocked id keeps the mtime sent, or its old acked mtime when it was skipped. Deferred ids have no new mtime, so they are sent again.
function mergeBlockedAck(acked, plan) {
  const next = {};
  for (const id of plan.ids) {
    if (plan.mtimes[id] !== undefined) next[id] = plan.mtimes[id];
    else if (acked[id] !== undefined) next[id] = acked[id];
  }
  return next;
}
// Written atomically. A failure is logged once and never changes the run's result.
function writeBlockedAck(file, map, log = (s) => process.stderr.write(`${s}\n`)) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeJsonAtomicSync(file, map);
  } catch (e) {
    log(`node-heartbeat: could not write the blocked details ack map: ${String((e && e.message) || e).slice(0, 200)}`);
  }
}

// A node pause whose lanes list is non-empty holds only those lanes, not the whole node, so it is not reported as a node pause.
function pausesWholeNode(marker) {
  if (!marker) return false;
  return !(Array.isArray(marker.lanes) && marker.lanes.length);
}

function defaultPost(url, token, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    let target;
    try { target = new URL(url); } catch (e) { reject(new Error('invalid AGENT_MANAGER_NODE_URL')); return; }
    const lib = target.protocol === 'https:' ? https : http;
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'Content-Length': Buffer.byteLength(body) };
    const req = lib.request(target, { method: 'POST', headers, timeout: timeoutMs }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

// Applies the reply's globalPause to this machine's markers. Returns "set", "cleared" or "none".
function applyReply(reply, env = process.env, now = Date.now()) {
  if (!reply || typeof reply.globalPause !== 'boolean') return 'none';
  const current = readPause('global', env, now);
  if (reply.globalPause) {
    if (current && current.source !== 'wok') return 'none';
    setPause('global', { reason: 'global pause from wok', source: 'wok', ttlMin: GLOBAL_PAUSE_TTL_MIN }, env, now);
    return 'set';
  }
  if (current && current.source === 'wok') {
    clearPause('global', env);
    return 'cleared';
  }
  return 'none';
}

// After a successful POST (a 2xx answer with a JSON reply) writes the heartbeat.okMarker file named in the nodes config (src/node-pull.js okMarkerFrom), atomically, holding
// the run's timestamp. Nothing is written when the key is unset. A write error is logged and never changes the run's result.
function writeOkMarker(env, at, log = (s) => process.stderr.write(`${s}\n`)) {
  try {
    const markerPath = okMarkerFrom(env);
    if (!markerPath) return;
    writeJsonAtomicSync(markerPath, { at: new Date(at).toISOString() });
  } catch (e) {
    log(`node-heartbeat: could not write the ok marker: ${String((e && e.message) || e).slice(0, 200)}`);
  }
}

async function runOnce({ env = process.env, now = () => Date.now(), post = defaultPost, deps = {} } = {}) {
  const cfg = config(env);
  const missing = [['AGENT_MANAGER_NODE_ID', cfg.id], ['AGENT_MANAGER_NODE_URL', cfg.url], ['AGENT_MANAGER_NODE_TOKEN_FILE', cfg.tokenFile]].filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) return { usage: true, error: `missing settings: ${missing.join(', ')}` };
  let token;
  try {
    token = readToken(cfg.tokenFile);
  } catch (e) {
    return { usage: true, error: `cannot read the token file: ${e.code || e.message}` };
  }
  const at = now();
  const ackFile = blockedAckPath(env);
  const ackedBefore = ackFile ? readBlockedAck(ackFile) : {};
  let blockedPlan = null;
  try { blockedPlan = planBlockedForHeartbeat(env, ackedBefore); } catch (e) { blockedPlan = null; }
  const wikiSent = wikiRefreshedSaved.slice();
  let answer;
  try {
    let planLimit = null;
    if (env.AGENT_MANAGER_LANE_FEED === 'on') {
      try { planLimit = await (deps.gatewaysPlanLimit || require('./node-lane-feed.js').gatewaysPlanLimit)({ env }); } catch (e) { planLimit = null; }
    }
    answer = await post(cfg.url, token, JSON.stringify(buildPayload(cfg, env, at, { ...deps, planLimit, blockedPlan })), cfg.timeoutMs);
  } catch (e) {
    return { sent: false, applied: 'none', reason: `could not reach wok: ${String((e && e.message) || e).slice(0, 120)}` };
  }
  if (answer.status < 200 || answer.status >= 300) return { sent: false, applied: 'none', status: answer.status, reason: `wok answered HTTP ${answer.status}` };
  // the ack map is written only after a 200 answer (the non-200 returns above)
  if (answer.status === 200 && blockedPlan && ackFile) writeBlockedAck(ackFile, mergeBlockedAck(ackedBefore, blockedPlan), deps.log);
  // the reported repos are cleared only once wok answered 2xx: a lost POST sends them again on the next heartbeat
  wikiRefreshedSaved = wikiRefreshedSaved.filter((r) => !wikiSent.includes(r));
  let reply;
  try {
    reply = JSON.parse(answer.text);
  } catch (e) {
    return { sent: true, applied: 'none', status: answer.status, reason: 'the reply was not JSON' };
  }
  const cap = reply && Number.isInteger(reply.concurrencyCap) && reply.concurrencyCap > 0 ? reply.concurrencyCap : null;
  const skillsSha = reply && typeof reply.skillsSha === 'string' && /^[0-9a-f]{40}$/.test(reply.skillsSha) ? reply.skillsSha : null;
  const applied = applyReply(reply, env, at);
  writeOkMarker(env, at, deps.log);
  const wikiRefresh = reply && Array.isArray(reply.wikiRefresh) ? reply.wikiRefresh.filter((r) => typeof r === 'string') : [];
  return { sent: true, applied, status: answer.status, globalPause: reply && typeof reply.globalPause === 'boolean' ? reply.globalPause : null, concurrencyCap: cap, skillsSha, ...(wikiRefresh.length ? { wikiRefresh } : {}) };
}

// Node code sync (FF-6 / 6d, FF-9 / FF-10 wiring): once per heartbeat, only when AGENT_MANAGER_CODE_PULL is exactly dry-run or on (off, unset or anything else returns before either
// module is loaded). After a heartbeat the registry answered (result.sent is true) src/node-code-sync-run.js syncCode looks for newer code wok published (and, with on, applies it);
// then, answered or not, src/node-code-restart-step.js codeRestartStep drains and restarts what an applied update needs and judges the rollback marker. Both run after the result line
// is printed, never change the exit code or the printed line, and a failure is one stderr line. The checkout is the one this file runs from; the pipeline dir comes from
// AGENT_MANAGER_PIPELINE_DIR. syncCode and restartStep are injectable for tests.
async function syncAfterHeartbeat(result, env, err, syncCode, restartStep) {
  if (!['dry-run', 'on'].includes(env.AGENT_MANAGER_CODE_PULL)) return;
  const nodeRepoDir = path.resolve(__dirname, '..');
  const pipelineDir = env.AGENT_MANAGER_PIPELINE_DIR;
  const answered = !!result && result.sent === true;
  if (answered) {
    try {
      const sync = syncCode || require('./node-code-sync-run.js').syncCode;
      await sync({ env, nodeRepoDir, pipelineDir });
    } catch (e) {
      err(`code sync: ${String((e && e.message) || e).slice(0, 200)}`);
    }
  }
  try {
    const step = restartStep || require('./node-code-restart-step.js').codeRestartStep;
    await step({ env, nodeRepoDir, pipelineDir, heartbeatOk: answered });
  } catch (e) {
    err(`code restart: ${String((e && e.message) || e).slice(0, 200)}`);
  }
}
// Node lane feed (node lane feeder 3/3): only when AGENT_MANAGER_LANE_FEED is exactly 'on' (default off), after the sync step and the result line, src/node-lane-feed.js feedLanes pins each task
// stamped for this node to a free cloud lane. Anything else returns before the module is loaded. Never changes the exit code or the printed line; a failure is one stderr line.
// The node's concurrencyCap from this heartbeat's registry reply (null when wok did not answer) is the feed's escalationCap: one lane per carry, up to it.
async function feedAfterHeartbeat(env, err, feed, result) {
  if (env.AGENT_MANAGER_LANE_FEED !== 'on') return;
  try {
    const run = feed || require('./node-lane-feed.js').feedLanes;
    await run({ env, pipelineDir: env.AGENT_MANAGER_PIPELINE_DIR, escalationCap: result && result.concurrencyCap ? result.concurrencyCap : null });
  } catch (e) {
    err(`lane feed: ${String((e && e.message) || e).slice(0, 200)}`);
  }
}
// Node lease hand-back: only when AGENT_MANAGER_LEASE_HANDBACK is exactly 'on' (default off) and the registry answered this heartbeat (result.sent is true), src/node-lease-handback.js
// handBackStranded gives back the claimed tasks whose drafts sit in the drafting folder of a lane that is off, so they stop filling the node's cap. Anything else returns before the module is
// loaded. Never changes the exit code or the printed line; a failure is one stderr line.
async function handBackAfterHeartbeat(result, env, err, handBack) {
  if (env.AGENT_MANAGER_LEASE_HANDBACK !== 'on' || !result || result.sent !== true) return;
  try {
    const run = handBack || require('./node-lease-handback.js').handBackStranded;
    await run({ env, pipelineDir: env.AGENT_MANAGER_PIPELINE_DIR });
  } catch (e) {
    err(`lease hand-back: ${String((e && e.message) || e).slice(0, 200)}`);
  }
}
// Skills pull: only when AGENT_MANAGER_SKILLS_PULL is exactly 'on', AGENT_MANAGER_SKILLS_DIR is set and the registry answered with a skillsSha that differs from that
// checkout's HEAD. One git pull --ff-only (60 s bound); a checkout that cannot fast-forward (local commits, local edits) stays as it is and the failure is one stderr
// line, so the registry's behind notice tells the owner. Never changes the exit code or the printed line. git is injectable for tests.
async function skillsAfterHeartbeat(result, env, err, deps = {}) {
  if (env.AGENT_MANAGER_SKILLS_PULL !== 'on') return;
  const dir = String(env.AGENT_MANAGER_SKILLS_DIR || '').trim();
  if (!dir || !result || result.sent !== true || !result.skillsSha) return;
  try {
    const before = readCodeSha(dir, deps);
    if (before === result.skillsSha) return;
    const execGit = deps.execGit || ((args) => childProcess.execFileSync('git', args, { timeout: 60000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
    execGit(['-C', dir, 'pull', '--ff-only', '-q']);
    const after = readCodeSha(dir, deps);
    err(`skills: ${String(before).slice(0, 8)} -> ${String(after).slice(0, 8)} (pushed ${result.skillsSha.slice(0, 8)})`);
  } catch (e) {
    err(`skills pull: ${String((e && (e.stderr || e.message)) || e).trim().slice(0, 200)}`);
  }
}
// Wiki refresh (step 2): for each repo the registry reply names in wikiRefresh, one git pull --ff-only in its clean copy under AGENT_MANAGER_WIKI_CLONES_DIR (60 s bound). A repo
// that pulled is saved for the next POST as wikiRefreshed. A failure is one stderr line and that repo is not saved, so the registry keeps it pending. git is injectable for tests.
async function wikiRefreshAfterHeartbeat(result, env, err, deps = {}) {
  if (!result || result.sent !== true || !Array.isArray(result.wikiRefresh) || !result.wikiRefresh.length) return;
  const base = String(env.AGENT_MANAGER_WIKI_CLONES_DIR || '').trim();
  if (!base) { err('wiki refresh: AGENT_MANAGER_WIKI_CLONES_DIR is not set, nothing pulled'); return; }
  const execGit = deps.execGit || ((args) => childProcess.execFileSync('git', args, { timeout: 60000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  for (const repo of result.wikiRefresh) {
    try {
      if (!/^[A-Za-z0-9._-]+$/.test(repo)) throw new Error(`not a repo name: ${repo.slice(0, 80)}`);
      execGit(['-C', path.join(base, repo), 'pull', '--ff-only', '-q']);
      if (!wikiRefreshedSaved.includes(repo)) wikiRefreshedSaved.push(repo);
    } catch (e) {
      err(`wiki refresh ${repo}: ${String((e && (e.stderr || e.message)) || e).trim().slice(0, 200)}`);
    }
  }
}
async function main(env = process.env, out = (s) => process.stdout.write(`${s}\n`), err = (s) => process.stderr.write(`${s}\n`), deps = {}) {
  const argv = deps.argv || process.argv.slice(2);
  const requireReply = argv.includes('--require-reply');
  const result = await (deps.runOnce || runOnce)({ env });
  if (result.usage) {
    err(result.error);
    return 2;
  }
  out(JSON.stringify(result));
  await syncAfterHeartbeat(result, env, err, deps.syncCode, deps.restartStep);
  await feedAfterHeartbeat(env, err, deps.feedLanes, result);
  await handBackAfterHeartbeat(result, env, err, deps.handBack);
  await skillsAfterHeartbeat(result, env, err, deps.skills || {});
  await wikiRefreshAfterHeartbeat(result, env, err, deps.wiki || {});
  if (requireReply && result.sent === false) {
    err(result.reason);
    return 1;
  }
  return 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; });
}

module.exports = { config, readToken, freeRamGb, readCodeSha, buildPayload, applyReply, runOnce, main, syncAfterHeartbeat, feedAfterHeartbeat, handBackAfterHeartbeat, skillsAfterHeartbeat, wikiRefreshAfterHeartbeat, GLOBAL_PAUSE_TTL_MIN };
