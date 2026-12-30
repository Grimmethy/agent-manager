'use strict';

// Node pull (multi-node plan): asks the claim endpoint for work when this node has a free worker. A task that comes back is
// written into this machine's queue/adhoc/ (writeAdhoc from src/node-intake-server.js) stamped leasedTo: <node id>.
// pullOnce never throws. Daemon entry: node src/node-pull.js --daemon. All timers come from deps. Besides the debounce and retry timers, there is one 10-minute safety re-check timer, armed only after a successful pullOnce and never while a retry timer is pending.
//
// Settings: AGENT_MANAGER_CLAIM_URL (POST target), AGENT_MANAGER_NODE_TOKEN_FILE (token file, read and trimmed),
// AGENT_MANAGER_NODE_ID (sent as id), AGENT_MANAGER_PIPELINE_DIR (where adhoc records are written).
// The response repo.remoteUrl is the clone URL; no local path is taken from the response.

const fs = require('fs');
const path = require('path');
const { checkDrift, readMaxBehind } = require('./node-code-drift.js');
const { writeJsonAtomicSync } = require('./atomic-write.js');

const DEBOUNCE_MS = 2000;
const BACKOFF_FIRST_MS = 30000;
const BACKOFF_CAP_MS = 60000;
// Default give-up bound: after this many consecutive failures the daemon stops arming retries until restart or a manual trigger. Overridden by pull.giveUpAfterFailures in the nodes config (giveUpAfterFailuresFrom).
const DEFAULT_GIVE_UP_AFTER_FAILURES = 20;
// FF-2/2f: consecutive thrown claim-fetch failures before the wok recovery step runs (each failure from this count on runs it).
const RECOVERY_FAILURE_THRESHOLD = 3;
// Ceiling on a server-supplied retryAfterSec, so one response cannot park the node for an unbounded time.
const RETRY_AFTER_MAX_SEC = 3600;
// The held-id cap before a registry reply says otherwise: the same value as MAX_HELD_IDS in the daemon entry module beside this file (src/node-pull with an -entry suffix). Kept as a literal so this file does not require that module.
const HELD_IDS_DEFAULT = 1000;
// Bound on the claim POST so a stuck server cannot hang a pull forever.
const CLAIM_TIMEOUT_MS = 30000;
const SAFETY_RECHECK_MS = 10 * 60 * 1000;
const WATCHED_QUEUES = ['adhoc', 'pending', 'blocked', 'review', 'node-review', 'node-outbox'];
const DRAFTING_DIR = 'drafting';

function defaultLog(message) {
  process.stderr.write(String(message) + '\n');
}

function errorMessage(e) {
  return e && e.message ? e.message : String(e);
}

// Names of the subdirectories directly inside dir; [] if dir cannot be read.
function defaultListDirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch (e) {
    return [];
  }
}

function resolveDeps(deps = {}) {
  return {
    fetch: deps.fetch || ((...args) => fetch(...args)),
    ensureRepo: deps.ensureRepo || (async () => { throw new Error('ensureRepo dependency is not wired'); }),
    writeAdhoc: deps.writeAdhoc || ((dir, record) => require('./node-intake-server.js').writeAdhoc(dir, record)),
    archiveOldCopies: deps.archiveOldCopies || ((dir, taskId, log) => require('./node-stale-copies.js').archiveTerminalCopies(dir, taskId, { reason: 'stamped for this node again (escalation)', log })),
    log: deps.log || defaultLog,
    now: deps.now || (() => Date.now()),
    setTimeout: deps.setTimeout || setTimeout,
    clearTimeout: deps.clearTimeout || clearTimeout,
    watch: deps.watch || fs.watch,
    listDirs: deps.listDirs || defaultListDirs,
    classes: deps.classes,
    isPaused: deps.isPaused || (() => false),
    heldIds: deps.heldIds || (() => []),
    inFlightIds: deps.inFlightIds,
    blockedIds: deps.blockedIds,
    isWorkerFree: deps.isWorkerFree || (() => true),
    fullNodeSummary: deps.fullNodeSummary || (() => null),
    codeSha: deps.codeSha || null,
    masterSha: deps.masterSha || null,
    countBehind: deps.countBehind || (() => null),
    wokRecover: deps.wokRecover || null,
    giveUpAfter: DEFAULT_GIVE_UP_AFTER_FAILURES,
  };
}

function makeState() {
  return { backoffMs: 0, nextAllowedAt: 0, maxHeldIds: HELD_IDS_DEFAULT, consecutiveFailures: 0, gaveUp: false, gaveUpSince: null, lastFailureReason: null, wokShuttingDown: false, wokShuttingDownSince: null, recoverySuppressedCount: 0, recoverySuppressed: [], arrivals: new Map(), repoChains: new Map() };
}

// Give-up bound from the nodes config: the top-level "pull" key, {"pull": {"giveUpAfterFailures": N}}, in the file named by AGENT_MANAGER_NODES_CONFIG.
// An unset env var, a missing or unparseable file, an absent key, or a value that is not a positive integer gives DEFAULT_GIVE_UP_AFTER_FAILURES.
// Never throws: it is read on the failure path, which must not throw.
function giveUpAfterFailuresFrom(env = process.env) {
  try {
    const configPath = String((env && env.AGENT_MANAGER_NODES_CONFIG) || '').trim();
    if (!configPath) return DEFAULT_GIVE_UP_AFTER_FAILURES;
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const pull = parsed && typeof parsed === 'object' ? parsed.pull : null;
    if (!pull || typeof pull !== 'object') return DEFAULT_GIVE_UP_AFTER_FAILURES;
    const value = pull.giveUpAfterFailures;
    return Number.isInteger(value) && value > 0 ? value : DEFAULT_GIVE_UP_AFTER_FAILURES;
  } catch (e) {
    return DEFAULT_GIVE_UP_AFTER_FAILURES;
  }
}

// The marker file named by heartbeat.okMarker in the nodes config (same file and never-throws rules as giveUpAfterFailuresFrom). null when unset or unreadable.
// A gave-up daemon watches this file and resumes on a change (resumeFromGaveUp in startDaemon).
function okMarkerFrom(env = process.env) {
  try {
    const configPath = String((env && env.AGENT_MANAGER_NODES_CONFIG) || '').trim();
    if (!configPath) return null;
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const heartbeat = parsed && typeof parsed === 'object' ? parsed.heartbeat : null;
    const marker = heartbeat && typeof heartbeat === 'object' ? heartbeat.okMarker : null;
    return typeof marker === 'string' && marker.trim() ? marker.trim() : null;
  } catch (e) {
    return null;
  }
}

// The state file named by pull.stateFile in the nodes config (same file and never-throws rules as okMarkerFrom). null when unset, empty or unreadable.
function stateFileFrom(env = process.env) {
  try {
    const configPath = String((env && env.AGENT_MANAGER_NODES_CONFIG) || '').trim();
    if (!configPath) return null;
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const pull = parsed && typeof parsed === 'object' ? parsed.pull : null;
    const stateFile = pull && typeof pull === 'object' ? pull.stateFile : null;
    return typeof stateFile === 'string' && stateFile.trim() ? stateFile.trim() : null;
  } catch (e) {
    return null;
  }
}

// Writes the pull state record atomically to stateFile. Does nothing when stateFile is null. A write error is logged and never rethrown, so the daemon keeps running.
function writePullState(stateFile, record) {
  if (!stateFile) return;
  try {
    writeJsonAtomicSync(stateFile, record);
  } catch (e) {
    defaultLog(`node-pull: could not write pull state to ${stateFile}: ${errorMessage(e)}`);
  }
}

// Strips the query string, fragment and user:pass@ credentials from every http(s) URL in a log line, so a token or password in a URL never reaches the log.
function redactForLog(text) {
  return String(text).replace(/(https?:\/\/)([^\s\/?#@]*@)?([^\s?#]*)(\?[^\s#]*)?(#\S*)?/gi, (m, scheme, userinfo, rest) => scheme + rest);
}

// The reason a thrown error is recorded with: its code (when it has one) and its message.
function failureReasonOf(e) {
  const msg = errorMessage(e);
  const code = e && e.code ? String(e.code) : '';
  return code ? `${code}: ${msg}` : msg;
}

// Clean-shutdown gate (FF-2/2e). wok's crash-recover unit posts {event: 'shutting-down'} to the registry when it stops (src/announce-shutdown.js), and the
// registry names it in its /claim and /heartbeat replies as shuttingDown: {id, at}. While state.wokShuttingDown is set, the node-side recovery trigger
// (SSH crash-recover / Wake-on-LAN, FF-2 later pieces) must not act: it calls recoveryAllowed() first. The flag clears on the next successful fetch or
// heartbeat reply (clearOnSuccess). A crash sends no event, so the flag is never set and recovery stays allowed. The target node id comes from config
// (AGENT_MANAGER_RECOVERY_TARGET_ID); with none configured, an event from any node counts.
function recoveryTargetFrom(env = process.env) {
  return String((env && env.AGENT_MANAGER_RECOVERY_TARGET_ID) || '').trim() || null;
}

function onRegistryEvent(state, evt, now = Date.now(), targetId = null) {
  if (!state || !evt || evt.event !== 'shutting-down') return false;
  if (targetId && evt.id !== targetId) return false;
  state.wokShuttingDown = true;
  state.wokShuttingDownSince = typeof evt.at === 'string' && evt.at ? evt.at : new Date(now).toISOString();
  return true;
}

function clearOnSuccess(state) {
  if (!state) return;
  state.wokShuttingDown = false;
  state.wokShuttingDownSince = null;
}

function recoveryAllowed(state, targetId = null, { now = Date.now(), log = defaultLog, configuredTarget = null } = {}) {
  if (!state || state.wokShuttingDown !== true) return true;
  if (configuredTarget && targetId && targetId !== configuredTarget) return true;
  state.recoverySuppressedCount = (state.recoverySuppressedCount || 0) + 1;
  const record = { type: 'recovery-suppressed', id: targetId || configuredTarget || null, since: state.wokShuttingDownSince, at: new Date(now).toISOString() };
  if (!Array.isArray(state.recoverySuppressed)) state.recoverySuppressed = [];
  state.recoverySuppressed.push(record);
  if (state.recoverySuppressed.length > 50) state.recoverySuppressed.splice(0, state.recoverySuppressed.length - 50);
  log(`node-pull: recovery-suppressed: ${record.id || 'target'} announced a clean shutdown at ${record.since}`);
  return false;
}

// Applies a registry reply (claim or heartbeat) to the gate: a successful reply clears the flag, then a shuttingDown it names sets it again.
// The held-id cap a reply advertises: its maxHeldIds when that is a positive integer, else HELD_IDS_DEFAULT (an older registry sends none).
function heldCapFrom(value) {
  return Number.isInteger(value) && value > 0 ? value : HELD_IDS_DEFAULT;
}

function applyRegistryReply(state, body, now = Date.now(), targetId = null) {
  clearOnSuccess(state);
  state.maxHeldIds = heldCapFrom(body && body.maxHeldIds);
  if (body && body.shuttingDown && typeof body.shuttingDown === 'object') {
    onRegistryEvent(state, { event: 'shutting-down', id: body.shuttingDown.id, at: body.shuttingDown.at }, now, targetId);
  }
}

// Records an error: 30 s on the first one, doubling on each consecutive one, capped at 60 seconds.
function failure(d, state, error) {
  const reason = redactForLog(error);
  state.lastFailureReason = reason;
  state.consecutiveFailures = (state.consecutiveFailures || 0) + 1;
  const bound = d.giveUpAfter || DEFAULT_GIVE_UP_AFTER_FAILURES;
  if (state.consecutiveFailures >= bound) {
    state.gaveUp = true;
    state.gaveUpSince = new Date(d.now()).toISOString();
    writePullState(d.stateFile, { state: 'gave-up', since: state.gaveUpSince, lastFailureReason: state.lastFailureReason, failures: state.consecutiveFailures });
    d.log(`node-pull: ${reason}; giving up after ${state.consecutiveFailures} consecutive failures (restart or a manual trigger resumes)`);
    return { error: reason, nextAllowedAt: state.nextAllowedAt, gaveUp: true };
  }
  state.backoffMs = state.backoffMs ? Math.min(BACKOFF_CAP_MS, state.backoffMs * 2) : BACKOFF_FIRST_MS;
  state.nextAllowedAt = d.now() + state.backoffMs;
  d.log(`node-pull: ${reason}; next attempt in ${state.backoffMs} ms`);
  return { error: reason, nextAllowedAt: state.nextAllowedAt };
}

function readToken(file) {
  const token = fs.readFileSync(file, 'utf8').trim();
  if (!token) throw new Error('token file is empty');
  return token;
}

// Best-effort POST /release on the registry that served the claim (the claim URL with /claim swapped for /release). Never throws.
async function releaseLease(d, claimUrl, token, nodeId, taskId) {
  try {
    const url = claimUrl.replace(/\/claim$/, '/release');
    if (url === claimUrl) return false;
    const res = await d.fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ id: nodeId, taskId }),
    });
    return Boolean(res && res.ok);
  } catch (e) {
    return false;
  }
}

// The repo a handed-out task targets (src/task-target-repo.js getTaskTargetRepo), resolved from its promptContext.
// Lazily required so a missing or throwing helper means "no target" rather than a failed pull.
function resolveTaskTargetRepo(task) {
  try {
    const { getTaskTargetRepo } = require('./task-target-repo.js');
    return typeof getTaskTargetRepo === 'function' ? getTaskTargetRepo(task && task.promptContext) : null;
  } catch (e) {
    return null;
  }
}

// Makes sure the task's target repo is cloned on this node. Non-fatal: a failure is logged with the task id and the url, never thrown.
async function ensureTaskTargetRepo(d, task, claimRemoteUrl) {
  const target = resolveTaskTargetRepo(task);
  const targetUrl = target && typeof target.remoteUrl === 'string' ? target.remoteUrl.trim() : '';
  if (!targetUrl || targetUrl === claimRemoteUrl) return;
  const taskId = task && task.id;
  try {
    const result = await d.ensureRepo({ remoteUrl: targetUrl });
    if (result && result.ok === false) {
      d.log(`node-pull: warning: could not ensure target repo for task ${taskId} (${targetUrl}): ${result.reason || 'ensureRepo failed'}`);
    }
  } catch (e) {
    d.log(`node-pull: warning: could not ensure target repo for task ${taskId} (${targetUrl}): ${errorMessage(e)}`);
  }
}

// FF-2/2f: from the 3rd consecutive thrown claim-fetch failure on, run the wok recovery step (SSH crash-recover, then Wake-on-LAN), unless a clean
// shutdown is announced (recoveryAllowed). Never throws.
async function maybeRecover(d, env, state) {
  if (!d.wokRecover || state.gaveUp || (state.consecutiveFailures || 0) < RECOVERY_FAILURE_THRESHOLD) return;
  const target = recoveryTargetFrom(env);
  if (!recoveryAllowed(state, target, { now: d.now(), log: d.log, configuredTarget: target })) return;
  try {
    await d.wokRecover.recover();
  } catch (e) {
    d.log(`node-pull: wok recovery failed: ${errorMessage(e)}`);
  }
}

// Arrival work for a claimed task, once its remoteUrl is known: ensure the repo and the task's target repo, record the task as leased to this node, archive old copies of a pinned task, write it to queue/adhoc and log it. Returns { task, lease, repo } or the failure result; a thrown error reaches pullOnce's catch as before.
async function arrive(d, state, { body, id, pipelineDir, remoteUrl }) {
  const ensured = await d.ensureRepo({ remoteUrl });
  await ensureTaskTargetRepo(d, body.task, remoteUrl);
  const record = { ...body.task, leasedTo: id };
  // The node's own checkout of the task's repo, just cloned or fetched (2026-12-10: grimm drafted pipeline-ops and grillbot tasks in its agent-manager checkout with the
  // real repo read-only, and agent-manager tasks from a week-old base). scripts/local-worker.sh drafts the task there when the path is a git checkout.
  if (ensured && typeof ensured.path === 'string' && ensured.path.trim()) record.nodeRepoPath = ensured.path.trim();
  else delete record.nodeRepoPath; // never a path from an earlier claim (or from wok's copy)
  // Old copies of this task in terminal queues would mark the new lent copy a dead duplicate, so archive them first (held/stale-copies, nothing deleted). Runs for every task the registry lends, not only pinned ones.
  try { d.archiveOldCopies(pipelineDir, body.task.id, d.log); } catch (e) { d.log(`node-pull: could not archive old copies of ${body.task.id}: ${e.message}`); }
  if (!d.writeAdhoc(pipelineDir, record)) {
    return failure(d, state, `task ${body.task.id} is already queued`);
  }
  d.log(`node-pull: took task ${body.task.id}`);
  return { task: body.task, lease: body.lease, repo: { remoteUrl } };
}

// Background arrival (step 3 of 4): records the task in state.arrivals, runs arrive() behind the last arrival for the same repo url (state.repoChains), and returns at once.
// When it settles, the id leaves state.arrivals and state.onArrival is called if it is a function. A rejection goes through failure() with failureReasonOf(e), as pullOnce's catch does.
function startArrival(d, state, { body, id, pipelineDir, remoteUrl }) {
  const taskId = body.task.id;
  state.arrivals.set(taskId, remoteUrl);
  const prev = state.repoChains.get(remoteUrl) || Promise.resolve();
  const p = prev
    .catch(() => {})
    .then(() => arrive(d, state, { body, id, pipelineDir, remoteUrl }));
  state.repoChains.set(remoteUrl, p);
  const settle = () => {
    state.arrivals.delete(taskId);
    if (typeof state.onArrival === 'function') {
      try {
        state.onArrival();
      } catch (e) {
        d.log(`node-pull: onArrival failed: ${errorMessage(e)}`);
      }
    }
  };
  p.then(settle, (e) => {
    failure(d, state, failureReasonOf(e));
    settle();
  });
  return { task: body.task, arriving: true };
}

// resume: true lets exactly this one call run while state.gaveUp is set (used only by resumeFromGaveUp); the default is unchanged.
async function pullOnce({ env = process.env, deps = {}, state = makeState(), resume = false, background = false } = {}) {
  const d = resolveDeps(deps);
  d.giveUpAfter = giveUpAfterFailuresFrom(env);
  d.stateFile = stateFileFrom(env);
  if (state.gaveUp && !resume) return { error: 'gave up after consecutive failures', gaveUp: true };
  try {
    const claimUrl = String(env.AGENT_MANAGER_CLAIM_URL || '').trim();
    if (!claimUrl) return failure(d, state, 'AGENT_MANAGER_CLAIM_URL is not set');
    const pipelineDir = String(env.AGENT_MANAGER_PIPELINE_DIR || '').trim();
    if (!pipelineDir) return failure(d, state, 'AGENT_MANAGER_PIPELINE_DIR is not set');
    const id = String(env.AGENT_MANAGER_NODE_ID || '').trim();
    if (!id) return failure(d, state, 'AGENT_MANAGER_NODE_ID is not set');

    let token;
    try {
      token = readToken(String(env.AGENT_MANAGER_NODE_TOKEN_FILE || '').trim());
    } catch (e) {
      return failure(d, state, 'cannot read node token file');
    }

    // Check code drift before claiming: refuse if the node is behind the registry master by more than AGENT_MANAGER_NODE_MAX_BEHIND.
    const maxBehind = readMaxBehind();
    const driftResult = checkDrift({
      codeSha: d.codeSha,
      masterSha: d.masterSha,
      maxBehind,
      countBehind: d.countBehind,
    });
    if (driftResult.allow === false) {
      d.log(driftResult.message);
      return failure(d, state, driftResult.message);
    }

    // An absent classes key means "no class filter" on the claim side; an empty array would filter out every task, so it is never sent.
    const classes = Array.isArray(d.classes) ? d.classes : [];
    // The task ids this node already has (held or handled before): the registry never offers them again. An empty or unreadable list is not sent.
    let held = [];
    try { held = d.heldIds(d.log, state.maxHeldIds ?? HELD_IDS_DEFAULT); } catch (e) { held = []; }
    held = Array.isArray(held) ? held.filter((x) => typeof x === 'string' && x) : [];
    // What the node has in flight and what it ended as blocked: the registry gives back its dispatch claims for any other task. An unreadable or absent in-flight list is not sent (the registry then releases nothing).
    let inflight = null;
    try { inflight = typeof d.inFlightIds === 'function' ? d.inFlightIds() : null; } catch (e) { inflight = null; }
    inflight = Array.isArray(inflight) ? inflight.filter((x) => typeof x === 'string' && x) : null;
    let blocked = [];
    try { blocked = typeof d.blockedIds === 'function' ? d.blockedIds() : []; } catch (e) { blocked = []; }
    blocked = Array.isArray(blocked) ? blocked.filter((x) => typeof x === 'string' && x) : [];
    // Tasks still being cloned (arrivals): include their ids in held/inflight so the registry does not re-offer them while a clone is pending. Each id once.
    if (background) {
      for (const [taskId, repoUrl] of state.arrivals) {
        if (typeof taskId !== 'string' || !taskId) continue;
        if (!held.includes(taskId)) held.push(taskId);
        if (inflight !== null && !inflight.includes(taskId)) inflight.push(taskId);
      }
    }
    const requestBody = { id, ...(classes.length > 0 ? { classes } : {}), ...(held.length > 0 ? { held } : {}), ...(inflight ? { inflight } : {}), ...(inflight && blocked.length > 0 ? { blocked } : {}) };
    const res = await d.fetch(claimUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(CLAIM_TIMEOUT_MS),
    });
    if (!res || !res.ok) {
      state.maxHeldIds = HELD_IDS_DEFAULT; // a refused claim: the next claim asks for the default cap
      return failure(d, state, `claim request failed with HTTP ${res ? res.status : 'no response'}`);
    }
    const body = await res.json();
    if (!body || body.ok !== true) {
      state.maxHeldIds = HELD_IDS_DEFAULT; // a refused claim: the next claim asks for the default cap
      return failure(d, state, 'claim response was not ok');
    }
    state.backoffMs = 0;
    state.consecutiveFailures = 0;
    if (d.wokRecover && typeof d.wokRecover.reset === 'function') d.wokRecover.reset();
    applyRegistryReply(state, body, d.now(), recoveryTargetFrom(env));

    if (body.task) {
      const remoteUrl = String((body.repo && body.repo.remoteUrl) || '').trim();
      if (!remoteUrl) {
        // Hand the lease back (best effort) so the task is not held for its full TTL, and name it so the log shows which one.
        await releaseLease(d, claimUrl, token, id, body.task.id);
        return failure(d, state, `claim response has no repo.remoteUrl (task ${body.task.id})`);
      }
      if (background) return startArrival(d, state, { body, id, pipelineDir, remoteUrl });
      return await arrive(d, state, { body, id, pipelineDir, remoteUrl });
    }

    const sec = Number(body.retryAfterSec);
    state.nextAllowedAt = d.now() + (Number.isFinite(sec) && sec >= 0 ? Math.min(sec, RETRY_AFTER_MAX_SEC) * 1000 : BACKOFF_FIRST_MS);
    d.log(`node-pull: idle; wok asked to retry in ${Number.isFinite(sec) ? sec : 'unknown'} s`);
    return { task: null, retryAfterSec: body.retryAfterSec };
  } catch (e) {
    const f = failure(d, state, failureReasonOf(e));
    await maybeRecover(d, env, state);
    return f;
  }
}

// Targeted pull (FF-10): claim and fetch exactly one named task now. No debounce, no backoff state, no worker-free gate, no timer.
// Returns { taskId, result, reason }: 'found' (written to queue/adhoc/ stamped leasedTo), 'held' (already held here or already queued), or 'refused' (wok or the request refused it; reason is the reason). Never throws.
// Named refusals held in memory for this process: task id -> { reason, until }. A refused id is not sent again while the refusal stands. Checked on the existing pull; no timer.
const refusedNamed = new Map();

// A refusal with a reason is held until retryAfterSec has passed, or until restart when the answer carries no retryAfterSec. A null task with no reason is not held.
function rememberRefusal(taskId, body, now) {
  if (!body || typeof body.reason !== 'string' || !body.reason.trim()) return;
  const sec = Number(body.retryAfterSec);
  const finite = body.retryAfterSec !== undefined && body.retryAfterSec !== null && Number.isFinite(sec) && sec >= 0;
  refusedNamed.set(taskId, { reason: body.reason, until: finite ? now + sec * 1000 : Infinity });
}

async function pullTaskOnce({ taskId, env = process.env, deps = {} } = {}) {
  const d = resolveDeps(deps);
  const refused = (reason) => ({ taskId, result: 'refused', reason });
  let claimed = false;
  let claimUrl = '';
  let token = '';
  let nodeId = '';
  try {
    if (!taskId) return refused('no task id given');
    let held = [];
    try { held = d.heldIds(d.log, HELD_IDS_DEFAULT); } catch (e) { held = []; }
    if (Array.isArray(held) && held.includes(taskId)) return { taskId, result: 'held', reason: 'already held by this node' };
    claimUrl = String(env.AGENT_MANAGER_CLAIM_URL || '').trim();
    if (!claimUrl) return refused('AGENT_MANAGER_CLAIM_URL is not set');
    const pipelineDir = String(env.AGENT_MANAGER_PIPELINE_DIR || '').trim();
    if (!pipelineDir) return refused('AGENT_MANAGER_PIPELINE_DIR is not set');
    nodeId = String(env.AGENT_MANAGER_NODE_ID || '').trim();
    if (!nodeId) return refused('AGENT_MANAGER_NODE_ID is not set');
    try {
      token = readToken(String(env.AGENT_MANAGER_NODE_TOKEN_FILE || '').trim());
    } catch (e) {
      return refused('cannot read node token file');
    }
    const drift = checkDrift({ codeSha: d.codeSha, masterSha: d.masterSha, maxBehind: readMaxBehind(), countBehind: d.countBehind });
    if (drift.allow === false) return refused(drift.message);
    const hold = refusedNamed.get(taskId);
    if (hold) {
      if (hold.until === Infinity || d.now() < hold.until) return refused(hold.reason);
      refusedNamed.delete(taskId);
    }
    const res = await d.fetch(claimUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ id: nodeId, task: taskId }),
      signal: AbortSignal.timeout(CLAIM_TIMEOUT_MS),
    });
    if (!res || !res.ok) return refused(`claim request failed with HTTP ${res ? res.status : 'no response'}`);
    const body = await res.json();
    if (!body || body.ok !== true) return refused((body && body.reason) || 'claim response was not ok');
    if (!body.task) {
      rememberRefusal(taskId, body, d.now());
      return refused(body.reason || `wok did not hand out task ${taskId}`);
    }
    if (body.task.id !== taskId) {
      // wok lent a different task for a claim naming taskId: release only the task that came, then log and refuse.
      await releaseLease(d, claimUrl, token, nodeId, body.task.id);
      d.log(`wok lent ${body.task.id} for a claim naming ${taskId}; leaving it to lease expiry`);
      return refused(body.reason || `wok did not hand out task ${taskId}`);
    }
    claimed = true;
    const remoteUrl = String((body.repo && body.repo.remoteUrl) || '').trim();
    if (!remoteUrl) {
      await releaseLease(d, claimUrl, token, nodeId, taskId);
      claimed = false;
      return refused(`claim response has no repo.remoteUrl (task ${taskId})`);
    }
    const ensured = await d.ensureRepo({ remoteUrl });
    await ensureTaskTargetRepo(d, body.task, remoteUrl);
    const record = { ...body.task, leasedTo: nodeId };
    if (ensured && typeof ensured.path === 'string' && ensured.path.trim()) record.nodeRepoPath = ensured.path.trim();
    else delete record.nodeRepoPath;
    if (body.task.pinnedWorker === nodeId) {
      try { d.archiveOldCopies(pipelineDir, taskId, d.log); } catch (e) { d.log(`node-pull: could not archive old copies of ${taskId}: ${errorMessage(e)}`); }
    }
    if (!d.writeAdhoc(pipelineDir, record)) return { taskId, result: 'held', reason: `task ${taskId} is already queued` };
    d.log(`node-pull: took task ${taskId} (targeted)`);
    claimed = false;
    return { taskId, result: 'found', reason: null };
  } catch (e) {
    if (claimed) await releaseLease(d, claimUrl, token, nodeId, taskId);
    return refused(errorMessage(e));
  }
}

// Daemon: one pull at start, then one pull per (debounced) change in queue/adhoc/ while the worker is free and not paused,
// with pulls serialized and backoff or retryAfterSec gates honored through a single re-armed timer.
function startDaemon({ env = process.env, deps = {} } = {}) {
  const d = resolveDeps(deps);
  // FF-2/2f: the real wok recovery step runs unless the caller injected one (a `wokRecover` key in deps, possibly null).
  if (!('wokRecover' in deps)) d.wokRecover = require('./wok-recover.js').makeWokRecover({ log: d.log });
  const state = makeState();
  const pipelineDir = String(env.AGENT_MANAGER_PIPELINE_DIR || '').trim();
  let debounceTimer = null;
  let retryTimer = null;
  let inFlight = false;
  let pending = false;
  let stopped = false;
  // In-memory only: true after the first 'node full' line of an episode; reset when a worker slot is free.
  let fullNodeLogged = false;
  const queueWatchers = [];
  const draftWatchers = new Map();
  let safetyTimer = null;
  let markerWatcher = null;

  const clear = (t) => {
    if (t) d.clearTimeout(t);
    return null;
  };

  const trigger = () => {
    if (stopped || state.gaveUp) return;
    if (inFlight) {
      pending = true;
      return;
    }
    if (d.isPaused()) return;
    if (!d.isWorkerFree(state.arrivals.size)) {
      if (!fullNodeLogged) {
        let summary = null;
        try { summary = d.fullNodeSummary(); } catch (e) { summary = null; }
        if (summary && Number.isFinite(summary.held) && Number.isFinite(summary.max)) {
          fullNodeLogged = true;
          d.log(`node full: holding ${summary.held} of ${summary.max} claimed tasks; not pulling until a slot frees`);
        }
      }
      return;
    }
    fullNodeLogged = false;
    if (d.now() < state.nextAllowedAt) {
      armRetry();
      return;
    }
    inFlight = true;
    pullOnce({ env, deps: d, state, background: true }).then((res) => {
      inFlight = false;
      if (stopped) return;
      if (state.gaveUp) {
        // Gave up: no retry and no safety timer until restart or a manual trigger.
        safetyTimer = clear(safetyTimer);
        retryTimer = clear(retryTimer);
        watchMarker();
      } else if (state.nextAllowedAt > d.now()) {
        // Error or retryAfterSec: retry only. Never a safety timer alongside it.
        safetyTimer = clear(safetyTimer);
        armRetry();
      } else if (res && res.arriving) {
        // A background arrival: the task is being cloned, re-check free slots now. The safety timer is armed first, so a full node with a lost watch event still wakes up.
        armSafety();
        trigger();
      } else {
        armSafety();
      }
      if (pending) {
        pending = false;
        trigger();
      }
    });
  };

  // Hook for background arrivals: when a cloned task settles (or fails), re-check free slots.
  state.onArrival = trigger;

  // Resume from a gave-up state on a marker-file event: one fetch through pullOnce, under the in-flight guard. No timers.
  // Success clears gaveUp and the failure count; failure leaves the daemon gave-up.
  const resumeFromGaveUp = (source) => {
    if (!state.gaveUp) return;
    if (stopped || inFlight) return;
    inFlight = true;
    const since = state.gaveUpSince;
    pullOnce({ env, deps: d, state, resume: true }).then((res) => {
      inFlight = false;
      if (stopped) return;
      if (res && !res.error) {
        state.gaveUp = false;
        state.gaveUpSince = null;
        state.consecutiveFailures = 0;
        state.backoffMs = 0;
        writePullState(stateFileFrom(env), { state: 'ok', since, lastFailureReason: null, failures: 0 });
        d.log(`node-pull: resumed from gave-up on ${source || 'marker event'}`);
        // Re-enter the normal path: the same follow-up the trigger() handler does after a pull.
        if (state.nextAllowedAt > d.now()) armRetry();
        else armSafety();
        if (pending) {
          pending = false;
          trigger();
        }
      } else {
        state.gaveUp = true;
        state.gaveUpSince = since;
        d.log(`node-pull: resume on ${source || 'marker event'} failed; still gave up`);
      }
    });
  };

  // Watches the heartbeat.okMarker file once the daemon has given up; each change calls resumeFromGaveUp.
  const watchMarker = () => {
    if (markerWatcher || stopped) return;
    const markerPath = okMarkerFrom(env);
    if (!markerPath) return;
    markerWatcher = watchDir(markerPath, 'heartbeat.okMarker', () => resumeFromGaveUp('ok-marker'));
  };

  const armRetry = () => {
    retryTimer = clear(retryTimer);
    const wait = Math.max(0, state.nextAllowedAt - d.now());
    // poll-ok: server-directed retryAfterSec/backoff; idle cost = one POST per retryAfterSec (not measured in this pass)
    retryTimer = d.setTimeout(() => {
      retryTimer = null;
      trigger();
    }, wait);
  };

  const armSafety = () => {
    safetyTimer = clear(safetyTimer);
    // poll-ok: safety net for dropped fs.watch events; fires at most once per 10 min, re-arms only after a successful pullOnce, stops when paused or on error. Idle cost: one wake per 10 min (unmeasured in this pass).
    safetyTimer = d.setTimeout(() => {
      safetyTimer = null;
      trigger();
    }, SAFETY_RECHECK_MS);
  };

  const onWatch = () => {
    debounceTimer = clear(debounceTimer);
    debounceTimer = d.setTimeout(() => {
      debounceTimer = null;
      trigger();
    }, DEBOUNCE_MS);
  };

  const watchDir = (dir, label, handler) => {
    try {
      const w = d.watch(dir, handler);
      if (w && typeof w.on === 'function') {
        w.on('error', (e) => d.log(`node-pull: watch error on ${label}: ${errorMessage(e)}`));
      }
      return w;
    } catch (e) {
      d.log(`node-pull: cannot watch ${label}: ${errorMessage(e)}`);
      return null;
    }
  };

  // Opens watchers for new worker subdirectories of queue/drafting and closes those whose directory is gone.
  const syncDraftWatchers = () => {
    const draftingDir = path.join(pipelineDir, 'queue', DRAFTING_DIR);
    const names = new Set(d.listDirs(draftingDir));
    for (const [name, handle] of draftWatchers) {
      if (!names.has(name)) {
        if (handle && typeof handle.close === 'function') handle.close();
        draftWatchers.delete(name);
      }
    }
    for (const name of names) {
      if (!draftWatchers.has(name)) {
        const handle = watchDir(path.join(draftingDir, name), `queue/${DRAFTING_DIR}/${name}`, onWatch);
        if (handle) draftWatchers.set(name, handle);
      }
    }
  };

  if (pipelineDir) {
    // queue/node-review is made by the first draft that lands there; a watch on a missing folder fails and is not retried, so it is made here.
    if (fs.existsSync(path.join(pipelineDir, 'queue'))) {
      try { fs.mkdirSync(path.join(pipelineDir, 'queue', 'node-review'), { recursive: true }); } catch (e) { d.log(`node-pull: cannot make queue/node-review: ${errorMessage(e)}`); }
    }
    for (const name of WATCHED_QUEUES) {
      const handle = watchDir(path.join(pipelineDir, 'queue', name), `queue/${name}`, onWatch);
      if (handle) queueWatchers.push(handle);
    }
    // Known gap: if queue/drafting does not exist at startup its watch fails and is not retried; it is picked up only after a restart.
    const draftHandle = watchDir(path.join(pipelineDir, 'queue', DRAFTING_DIR), `queue/${DRAFTING_DIR}`, () => {
      syncDraftWatchers();
      onWatch();
    });
    if (draftHandle) queueWatchers.push(draftHandle);
    syncDraftWatchers();
  } else {
    d.log('node-pull: AGENT_MANAGER_PIPELINE_DIR is not set; watching disabled');
  }

  trigger();

  return {
    trigger,
    onWatch,
    resumeFromGaveUp,
    stop() {
      stopped = true;
      debounceTimer = clear(debounceTimer);
      retryTimer = clear(retryTimer);
      safetyTimer = clear(safetyTimer);
      for (const w of queueWatchers) {
        if (w && typeof w.close === 'function') w.close();
      }
      queueWatchers.length = 0;
      if (markerWatcher && typeof markerWatcher.close === 'function') markerWatcher.close();
      markerWatcher = null;
      for (const w of draftWatchers.values()) {
        if (w && typeof w.close === 'function') w.close();
      }
      draftWatchers.clear();
    },
  };
}

module.exports = { pullOnce, pullTaskOnce, makeState, startDaemon, onRegistryEvent, clearOnSuccess, recoveryAllowed, applyRegistryReply, recoveryTargetFrom, okMarkerFrom, stateFileFrom, writePullState, DEBOUNCE_MS, BACKOFF_FIRST_MS, BACKOFF_CAP_MS, SAFETY_RECHECK_MS, WATCHED_QUEUES };

// Targeted pull (FF-10): node src/node-pull.js --task <id> claims and fetches that one task now and prints one JSON line { taskId, result, reason }.
if (require.main === module && process.argv.includes('--task')) {
  const at = process.argv.indexOf('--task');
  const taskId = process.argv[at + 1];
  if (!taskId || taskId.startsWith('--')) {
    process.stderr.write('node-pull: --task needs a task id\n');
    process.exitCode = 1;
  } else {
    const deps = { ensureRepo: require('./node-pull-entry.js').buildDaemonDeps(process.env).ensureRepo };
    pullTaskOnce({ taskId, env: process.env, deps }).then((r) => {
      process.stdout.write(JSON.stringify(r) + '\n');
    });
  }
}
if (require.main === module && process.argv.includes('--daemon')) {
  // The real dependencies (repo on demand, one claimed task at a time, pause marker, class filter) live in src/node-pull-entry.js.
  startDaemon({ env: process.env, deps: require('./node-pull-entry.js').buildDaemonDeps(process.env) });
}
