'use strict';

// Node-side claim (multi-node plan): picks the next task this node may take from the given pipelines, leases it
// (src/lease-ledger.js) and stamps leasedTo on wok's own record (same shape as lendTask in src/lend-task.js).
// Event-driven: each claimNext call is one claim attempt. Nothing here polls, sets timers or spawns processes.
//
// Defaults: claimant = nodeId = AGENT_MANAGER_NODE_ID; classes absent = no class filter; settle absent = no-op;
// readRemote = readRemoteUrl (src/remote-url.js), its result is kept on repo.remoteUrl ('' on failure).
// The unleased pool is ranked by pickClaimableTasks with the LEDGER OWNER as the worker (not the claimant), the same
// id claimableOnNode uses. Each pipeline dir's pending and adhoc lists keep their own pickClaimableTasks order, and
// those lists are merged globally by rankPriorityResolved (src/rank-priority.js), ties broken by file mtime then by
// list order. A candidate that isHubBlocked (src/hub-stickiness.js) or that cannot be lent is skipped and
// recorded in the skipped array; the scan continues with the next candidate.
//
// Filtered pipeline dirs (AGENT_MANAGER_NODE_FILTERED_DIRS, comma separated; AGENT_MANAGER_NODE_FILTER_SOURCES and AGENT_MANAGER_NODE_ALLOW_STACKED widen it, see eligibleForNode): a task in such a dir is claimed only when
// eligibleForNode holds (source 'manual', not stacked, domain in AGENT_MANAGER_NODE_FILTER_DOMAINS (default ['adhoc', 'default']),
// and filed for this repo or unscoped). Other tasks there are recorded in skipped as 'not-eligible-for-node'.
// Pipeline dirs not listed in AGENT_MANAGER_NODE_FILTERED_DIRS are unfiltered, exactly as before.
// A question (source 'role_question') is never offered to a node, in any dir: its answer is recorded in the record itself, which would stay on the node,
// and a node with an older checkout has no worker for it and would draft it as a code change.
// AGENT_MANAGER_NODE_SKIP_PREMIUM (true, 1 or on, trimmed and case-insensitive; default off) refuses tasks with premiumPriority true in every pipeline dir, filtered or not.
// `held` (array of task ids, default []) is a client-provided set of task ids this node already holds elsewhere. Tasks whose id is in `held` are skipped before
// lendLease and recorded in skipped as {taskId, reason: 'node-holds-it'}; the counter is `heldSkips` in the return object. The 500-id cap on the request body
// (src/node-pull.js) is enforced upstream; claimNext trusts the payload. Held ids are NOT filtered by node eligibility or by the protected queue/node dirs.
// Exception (owner 2026-12-10, escalations to grimm): a task stamped for this claimant (pinnedWorker equals the claimant, src/node-stamp-task.js) is offered even when
// the node holds it. The primary sends a task to a node on purpose, usually BECAUSE earlier drafts failed (often on that node), so the held rule would block exactly
// the escalations; the node archives its old copies when it takes the claim (src/node-pull.js, archiveTerminalCopies in src/node-stale-copies.js).

const fs = require('fs');
const path = require('path');
const { pickClaimableTasks } = require('./next-claimable-task.js');
const { isDependencySatisfied } = require('./task-sources.js');
const { findRecordFile, reclaimExpired } = require('./lend-task.js');
const { lendLease, cancelLease, expireLeases, listLeases } = require('./lease-ledger.js');
const { writeJsonAtomicSync } = require('./atomic-write.js');
const { isHubBlocked } = require('./hub-stickiness.js');
const { readRemoteUrl } = require('./remote-url.js');
const { workerNode } = require('./node-affinity.js');
const { rankPriorityResolved } = require('./rank-priority.js');
const { dispatchClaimNext, dispatchRelease } = require('./dispatch-claim.js');
const { readQueue } = require('./dispatch-queue-store.js');
const { countOutstandingLent, resolveNodeCap } = require('./node-cap.js');
const { overCap } = require('./cloud-pass-cap.js');
const { SOURCE: QUESTION_SOURCE } = require('./question.js');

// Node eligibility (filtered pipeline dirs only): work this node may take. By default plain manual work: not stacked hub pieces, not
// non-manual sources, not tasks filed for another repo. Premium tasks (premiumPriority true) are refused when skipPremium is on (AGENT_MANAGER_NODE_SKIP_PREMIUM, default off). Two settings widen it (owner decision 2026-11-16, to
// give grimm enough work): `sources` (AGENT_MANAGER_NODE_FILTER_SOURCES, default ['manual']) and `allowStacked` (AGENT_MANAGER_NODE_ALLOW_STACKED, default false).
// The domain list and the same-repo rule always apply. A stacked piece that is allowed still goes through the hub rules below (sticky branch, dependsOn).
function eligibleForNode(task, { pipelineDir, domains = ['adhoc', 'default'], sources = ['manual'], allowStacked = false, skipPremium = false } = {}) {
  if (!task || typeof task !== 'object') return false;
  if (skipPremium === true && task.premiumPriority === true) return false;
  if (!sources.includes(task.source)) return false;
  if (task.stacked && !allowStacked) return false;
  if (!domains.includes(task.domain)) return false;
  if (task.generatedForRepoRoot && path.resolve(task.generatedForRepoRoot) !== path.resolve(pipelineDir)) return false;
  return true;
}

function splitList(value) {
  return String(value || '').split(',').map((s) => s.trim()).filter(Boolean);
}

// Absolute, resolved pipeline dirs listed in AGENT_MANAGER_NODE_FILTERED_DIRS. Unset gives [].
function filteredDirs(env = process.env) {
  return splitList(env.AGENT_MANAGER_NODE_FILTERED_DIRS).map((d) => path.resolve(d));
}

// Domains a node may take from filtered dirs (AGENT_MANAGER_NODE_FILTER_DOMAINS). Unset or empty gives ['adhoc', 'default'].
function filterDomains(env = process.env) {
  const list = splitList(env.AGENT_MANAGER_NODE_FILTER_DOMAINS);
  return list.length ? list : ['adhoc', 'default'];
}

// Sources a node may take from filtered dirs (AGENT_MANAGER_NODE_FILTER_SOURCES). Unset or empty gives ['manual'].
function filterSources(env = process.env) {
  const list = splitList(env.AGENT_MANAGER_NODE_FILTER_SOURCES);
  return list.length ? list : ['manual'];
}

// True when a node may take stacked hub pieces from filtered dirs (AGENT_MANAGER_NODE_ALLOW_STACKED = true, 1 or on). Anything else is false.
function allowStackedFrom(env = process.env) {
  return ['true', '1', 'on'].includes(String(env.AGENT_MANAGER_NODE_ALLOW_STACKED || '').trim().toLowerCase());
}

// True when a node must refuse premium-priority tasks (AGENT_MANAGER_NODE_SKIP_PREMIUM = true, 1 or on). Anything else, including unset, is false.
function skipPremiumFrom(env = process.env) {
  return ['true', '1', 'on'].includes(String(env.AGENT_MANAGER_NODE_SKIP_PREMIUM || '').trim().toLowerCase());
}

// How many times a node reported this task blocked (history stage 'node-blocked <nodeId>', written by lend-task applyNodeBlock). A node that
// blocked it MAX_NODE_BLOCKS times is not offered the task again, so a task a node cannot do does not bounce between wok and that node.
const MAX_NODE_BLOCKS = 2;
function nodeBlockedCount(task, nodeId) {
  if (!task || !Array.isArray(task.history) || !nodeId) return 0;
  return task.history.filter((h) => h && h.stage === `node-blocked ${nodeId}`).length;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
}

function mtimeOf(file) {
  try { return fs.statSync(file).mtimeMs; } catch (e) { return Infinity; }
}

// The class of a task record. ASSUMPTION: the record carries taskClass or class; not yet verified against existing records.
// The repo a task is worked in. A project whose pipeline dir is not itself a git repo (grillbot-pipeline, cloud-providers-pipeline, agent-manager-pipeline-ops-pipeline) keeps its repo root on the
// record (generatedForRepoRoot); only agent-manager's pipeline dir IS its repo. Reading the remote from the pipeline dir made every other project's task 'no-remote' for a node (2026-12-05: managed
// pieces of grillbot and cloud-providers sat unclaimed at the head of the queue). Falls back to the pipeline dir when the record names no repo.
// Second fallback (2026-12-10, escalations to grimm): a record without generatedForRepoRoot in such a pipeline dir (pipeline-ops FF-2 sat stamped for grimm, never offered) takes the
// repo root of the registered project whose pipelineDir is this dir (projects.json, AGENT_MANAGER_PROJECTS_PATH for tests); only then the pipeline dir itself.
function repoRootOf(task, pipelineDir, env = process.env) {
  const named = task && typeof task.generatedForRepoRoot === 'string' ? task.generatedForRepoRoot.trim() : '';
  // A folder stored on the record that does not exist on this machine (a task handed back by a node keeps the node's own path) is ignored: fall back to the registered or pipeline repo.
  if (named) {
    const resolved = path.resolve(named);
    let isDir = false;
    try { isDir = fs.statSync(resolved).isDirectory(); } catch (e) { isDir = false; }
    if (isDir) return resolved;
  }
  const registered = registeredRepoRootFor(pipelineDir, env);
  return registered || pipelineDir;
}

// projects.json, read once per change of the file (claimNext asks for every candidate on every claim). [] when unreadable.
const projectsCache = { file: '', mtimeMs: -1, list: [] };
function registeredProjects(env = process.env) {
  const { readProjects, PROJECTS_PATH } = require('./pool-projects.js');
  const file = (env && env.AGENT_MANAGER_PROJECTS_PATH) || PROJECTS_PATH;
  let mtimeMs = -1;
  try { mtimeMs = fs.statSync(file).mtimeMs; } catch (e) { return []; }
  if (projectsCache.file !== file || projectsCache.mtimeMs !== mtimeMs) Object.assign(projectsCache, { file, mtimeMs, list: readProjects(file) });
  return projectsCache.list;
}

// The repoRoot of the projects.json entry whose pipelineDir is pipelineDir (compared by real path), or '' when none is registered or the file is unreadable.
function registeredRepoRootFor(pipelineDir, env = process.env) {
  if (!pipelineDir) return '';
  const real = (p) => { try { return fs.realpathSync(p); } catch (e) { return path.resolve(p); } };
  const list = registeredProjects(env);
  const want = real(pipelineDir);
  const hit = list.find((p) => p && typeof p.pipelineDir === 'string' && typeof p.repoRoot === 'string' && p.repoRoot.trim() && real(p.pipelineDir) === want);
  return hit ? path.resolve(hit.repoRoot) : '';
}

function taskClassOf(task) {
  return task.taskClass || task.class || null;
}

// Orders two candidates: sticky first, then lower rank priority, then older mtime. Negative = a is claimed first.
function compareCandidates(a, b) {
  if (a.sticky !== b.sticky) return a.sticky ? -1 : 1;
  if (a.rank !== b.rank) return a.rank < b.rank ? -1 : 1;
  if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs < b.mtimeMs ? -1 : 1;
  return 0;
}

// Merges ordered per-directory lists into one list. Each list keeps its own order: only list heads are compared,
// and on a full tie the earlier list wins.
function mergeCandidateLists(lists) {
  const queues = lists.map((list) => list.slice());
  const out = [];
  for (;;) {
    let best = -1;
    for (let i = 0; i < queues.length; i++) {
      if (queues[i].length === 0) continue;
      if (best < 0 || compareCandidates(queues[i][0], queues[best][0]) < 0) best = i;
    }
    if (best < 0) break;
    out.push(queues[best].shift());
  }
  return out;
}

// Dispatch-queue scan (claimFromDispatchQueue): the queue is read once and walked in order. An entry that cannot be handed out is recorded in skipped with its reason and passed
// over: it is never claimed, so it writes nothing and costs no try. The first usable entry is claimed (dispatchClaimNext) and stamped leasedTo. Only a claim or stamp that fails
// counts toward MAX_DISPATCH_TRIES; null when no entry is usable.
const MAX_DISPATCH_TRIES = 25;

// The record of a queue entry: its own project's pipeline dir first, then the other pipeline dirs. Returns { pipelineDir, file, record } or null.
function findDispatchRecord(taskId, { project, pipelineDirs = [] } = {}) {
  const dirs = [project, ...pipelineDirs].filter((d, i, all) => typeof d === 'string' && d.length > 0 && all.indexOf(d) === i);
  for (const dir of dirs) {
    const file = findRecordFile(dir, taskId);
    const record = file ? readJson(file) : null;
    if (record && typeof record === 'object') return { pipelineDir: dir, file, record };
  }
  return null;
}

// Pure node-gating predicate shared by the lease scan, the dispatch-queue scan and claimNamed. Returns { ok: true } or { ok: false, reason }.
// Checks run in this order: question, premium, cloud pass cap (only when ctx.pastCloudCap is a function), node eligibility in filtered dirs, blocked twice,
// pinned to another worker, stamped-only, classes, dependsOn (skipped when ctx.checkDeps is false; the dispatch path keeps its own dependsOn check after its hub/held rules).
// ctx: { claimant, pipelineDir, filtered (Set of resolved dirs), domains, sources, allowStacked, skipPremium, classes, stampedOnly, checkDeps = true, pastCloudCap (fn or null) }.
// It writes nothing.
function isLendable(task, ctx = {}) {
  if (!task || typeof task !== 'object') return { ok: false, reason: 'record-missing' };
  const { claimant, pipelineDir, filtered, domains, sources, allowStacked, skipPremium, classes, stampedOnly, checkDeps = true, pastCloudCap } = ctx;
  if (task.source === QUESTION_SOURCE) return { ok: false, reason: 'question-stays-on-primary' };
  if (skipPremium && task.premiumPriority === true) return { ok: false, reason: 'premium-skipped' };
  if (typeof pastCloudCap === 'function' && task.pinnedWorker !== claimant && pastCloudCap(task)) return { ok: false, reason: 'past-cloud-pass-cap' };
  if (filtered && filtered.has(path.resolve(pipelineDir)) && !eligibleForNode(task, { pipelineDir, domains, sources, allowStacked, skipPremium })) return { ok: false, reason: 'not-eligible-for-node' };
  if (nodeBlockedCount(task, claimant) >= MAX_NODE_BLOCKS) return { ok: false, reason: 'node-blocked-twice' };
  if (task.pinnedWorker && task.pinnedWorker !== claimant) return { ok: false, reason: 'pinned-to-another-worker' };
  if (stampedOnly && task.pinnedWorker !== claimant) return { ok: false, reason: 'not-stamped-for-node' };
  if (Array.isArray(classes) && !classes.includes(taskClassOf(task))) return { ok: false, reason: 'class-not-offered' };
  if (checkDeps && Array.isArray(task.dependsOn) && task.dependsOn.some((dep) => !isDependencySatisfied(pipelineDir, dep))) return { ok: false, reason: 'dependency-not-merged' };
  return { ok: true };
}

// The one lease-and-stamp write path (claimNext and claimNamed): lend the lease, re-read the record, stamp leasedTo.
// Returns { ok: true, lease, record } or { ok: false, reason } with reason 'already-leased', 'record-unreadable' or 'stamp-failed'; a lease taken is cancelled on failure.
function leaseAndStamp(taskId, pipelineDir, claimant, { now, env }) {
  const lease = lendLease(taskId, claimant, { ttlMs: 3600000, now, env });
  if (!lease) return { ok: false, reason: 'already-leased' };
  const file = findRecordFile(pipelineDir, taskId);
  const record = file ? readJson(file) : null;
  if (!record || typeof record !== 'object') {
    cancelLease(taskId, { env });
    return { ok: false, reason: 'record-unreadable' };
  }
  try {
    writeJsonAtomicSync(file, { ...record, leasedTo: claimant });
  } catch (e) {
    cancelLease(taskId, { env });
    return { ok: false, reason: 'stamp-failed' };
  }
  return { ok: true, lease, record };
}

function claimFromDispatchQueue({ claimant, pipelineDirs, classes, now, readRemote, requireRemote, skipped, held, env, recordLookup = findDispatchRecord }) {
  // The same node rules as the lease path (premium knob, filtered pipeline dirs, classes, blocked twice, hub branches): the dispatch queue orders the work, it does not widen what a node may take.
  const filtered = new Set(filteredDirs(env));
  const allowedDomains = filterDomains(env);
  const allowedSources = filterSources(env);
  const stackedAllowed = allowStackedFrom(env);
  const skipPremium = skipPremiumFrom(env);
  // AGENT_MANAGER_NODE_CLOUD_ONLY (comma separated node ids, read from the registry's env): a claimant listed there has only cloud lanes, so it is not lent a task past the
  // cloud pass cap (src/cloud-pass-cap.js overCap). A task stamped for the claimant (pinnedWorker) is still lent. Unreadable pass count -> not over, lent as today.
  const cloudOnly = splitList(env.AGENT_MANAGER_NODE_CLOUD_ONLY).includes(claimant);
  const pastCloudCap = (record) => { try { return overCap({ task: record, lane: { cloud: true }, env }).over; } catch (e) { return false; } };
  const readRecord = (taskId) => {
    for (const dir of pipelineDirs) {
      const f = findRecordFile(dir, taskId);
      if (f) return readJson(f);
    }
    return null;
  };
  const heldSet = new Set(Array.isArray(held) ? held : []);
  // Ids judged this call (unusable, or passed over after a failed claim): never judged twice, and never offered to dispatchClaimNext again.
  const judged = new Set();
  const isNodeEntry = (e) => Array.isArray(e.laneTypes) && (e.laneTypes.includes('node') || e.laneTypes.includes('all'));
  let failedClaims = 0;
  // One read of the queue, walked in order. A candidate is judged from its record; an unusable one is recorded in skipped and passed over (no write).
  for (const entry of readQueue()) {
    if (failedClaims >= MAX_DISPATCH_TRIES) break;
    if (!isNodeEntry(entry) || entry.claimedBy !== undefined || heldSet.has(entry.taskId) || judged.has(entry.taskId)) continue;
    const giveBack = (reason) => {
      skipped.push({ taskId: entry.taskId, reason });
      judged.add(entry.taskId);
    };
    const found = recordLookup(entry.taskId, { project: entry.project, pipelineDirs });
    if (!found) { giveBack('record-missing'); continue; }
    const { pipelineDir, file, record } = found;
    if (record.leasedTo && record.leasedTo !== claimant) { giveBack('leased-to-another-node'); continue; }
    if (record.pinnedWorker && record.pinnedWorker !== claimant) { giveBack('pinned-to-another-worker'); continue; }
    const verdict = isLendable(record, { claimant, pipelineDir, filtered, domains: allowedDomains, sources: allowedSources, allowStacked: stackedAllowed, skipPremium, classes, checkDeps: false, pastCloudCap: cloudOnly ? pastCloudCap : null });
    if (!verdict.ok) { giveBack(verdict.reason); continue; }
    if (isHubBlocked(record, claimant, now, { leases: listLeases(env), readRecord, env })) { giveBack('hub-blocked'); continue; }
    if (Array.isArray(held) && held.includes(entry.taskId)) { giveBack('node-holds-it'); continue; }
    if (Array.isArray(record.dependsOn) && record.dependsOn.some((dep) => !isDependencySatisfied(pipelineDir, dep))) { giveBack('dependency-not-merged'); continue; }
    const repoRoot = repoRootOf(record, pipelineDir, env);
    const remoteUrl = readRemote(repoRoot);
    if (requireRemote && !remoteUrl) { giveBack('no-remote'); continue; }
    // Usable: claim it. Every earlier candidate is judged or held, so the claim lands on this entry; anything else is given back and passed over.
    // A claim that lands on another entry (a stale-claimed one the walk skipped) is given back and judged, and the claim is tried again for this same walked entry,
    // still counting against MAX_DISPATCH_TRIES. When the tries run out, the entry claimed last has been given back and null is returned.
    for (;;) {
      const claimed = dispatchClaimNext(claimant, 'node', { now, env, skipTaskIds: [...heldSet, ...judged] });
      if (!claimed) return null;
      if (claimed.taskId === entry.taskId) break;
      dispatchRelease(claimed.taskId, claimant, { now, env });
      judged.add(claimed.taskId);
      failedClaims += 1;
      if (failedClaims >= MAX_DISPATCH_TRIES) return null;
    }
    try {
      writeJsonAtomicSync(file, { ...record, leasedTo: claimant });
    } catch (e) {
      dispatchRelease(entry.taskId, claimant, { now, env });
      giveBack('stamp-failed');
      failedClaims += 1;
      continue;
    }
    const { dependsOn, ...rest } = record;
    const verifiedIds = Array.isArray(dependsOn) ? dependsOn.slice() : [];
    const lent = { ...rest, leasedTo: claimant, dependsOnResolved: { ids: verifiedIds, checkedAt: now } };
    return { task: lent, lease: null, repo: { root: repoRoot, remoteUrl }, skipped, heldSkips: 0, dispatch: true };
  }
  return null;
}

function claimNext({ nodeId = process.env.AGENT_MANAGER_NODE_ID, claimant = nodeId, classes, pipelineDirs = [], env = process.env, now = Date.now(), settle, readRemote = readRemoteUrl, requireRemote = false, skipped = [], held = [], dispatchQueue = false, recordLookup } = {}) {
  if (!claimant) return null;
  // Dispatch-queue mode (laneType 'node'): claim the first usable 'node' entry from the dispatch queue and hand the node the REAL record, its repo and a leasedTo stamp.
  // Opt-in only (the registry passes it for the nodes it is told to serve from the queue). No lease row, no expireLeases, no lendLease: the claim lives on the queue entry and the node's heartbeat
  // (src/dispatch-claim.js), and src/dispatch-hold.js keeps the stamp from being healed while that claim is live.
  if (dispatchQueue === true) return claimFromDispatchQueue({ claimant, pipelineDirs, classes, now, readRemote, requireRemote, skipped, held, env, recordLookup });
  // Same owner id claimableOnNode uses: AGENT_MANAGER_NODE_ID, or 'wok' when unset.
  const ownerId = workerNode(env.AGENT_MANAGER_NODE_ID);
  // AGENT_MANAGER_NODE_STAMPED_ONLY (comma separated node ids, read from the registry's env): a claimant listed there is offered only the tasks stamped for it (pinnedWorker equals the
  // claimant, src/node-stamp-task.js), never the next ranked task. Unset or empty changes nothing.
  const stampedOnly = String(env.AGENT_MANAGER_NODE_STAMPED_ONLY || '').split(',').map((entry) => entry.trim()).filter(Boolean).includes(claimant);

  // Overdue leases go back to the pool through settle (expireLeases marks them expired and returns them).
  // With pipelineDirs, reclaimExpired takes each expired lease back in every dir. With none, expireLeases only marks the leases (there are no records to reclaim).
  const expired = pipelineDirs.length ? reclaimExpired({ pipelineDirs, now, env }) : expireLeases({ now, env });
  if (typeof settle === 'function') for (const row of expired) settle(row);

  const live = listLeases(env).filter((l) => l && l.state === 'lent' && Date.parse(l.expiresAt) > now);
  const leasedIds = new Set(live.map((l) => l.taskId));
  // Per-node cap on outstanding lent leases (src/node-cap.js): at the cap, no lease is taken for this node.
  if (nodeId) {
    const count = countOutstandingLent(nodeId, now, env);
    const cap = resolveNodeCap(nodeId, env);
    if (count >= cap) {
      return { task: null, skipped, reason: `at cap: ${count} of ${cap} leases held` };
    }
  }
  const readRecord = (taskId) => {
    for (const pipelineDir of pipelineDirs) {
      const file = findRecordFile(pipelineDir, taskId);
      if (file) return readJson(file);
    }
    return null;
  };
  // Hub stickiness: branches of tasks this claimant already holds, so a stacked branch keeps going to the same node.
  // Lease rows hold only taskId/nodeId/expiresAt, so the branch is read from the held task's record.
  const stickyBranches = new Set();
  for (const l of live) {
    if (l.nodeId !== claimant) continue;
    const held = readRecord(l.taskId);
    if (held && held.stacked && held.stacked.branch) stickyBranches.add(held.stacked.branch);
  }

  // Computed once per call: which pipeline dirs are filtered, and the domains allowed there.
  const filtered = new Set(filteredDirs(env));
  const allowedDomains = filterDomains(env);
  const allowedSources = filterSources(env);
  const stackedAllowed = allowStackedFrom(env);
  const skipPremium = skipPremiumFrom(env);

  // One ordered list per pipeline dir and sub-directory. pickClaimableTasks keeps its own order within each list.
  const lists = [];
  const seen = new Set();
  for (const pipelineDir of pipelineDirs) {
    for (const sub of ['pending', 'adhoc']) {
      const dir = path.join(pipelineDir, 'queue', sub);
      // Ranked by pickClaimableTasks with the ledger owner as the worker (pinned first, then priority and age).
      // pickClaimableTasks skips a task whose pinnedWorker is not the worker it ranks for, so with the ledger owner as the worker a task stamped for this claimant (src/node-stamp-task.js) would
      // never appear. Ask once more with the claimant as the worker and keep only the tasks stamped for it; they go first.
      const stampedNames = pickClaimableTasks(dir, claimant, { nodeId: ownerId }).filter((n) => {
        const t = readJson(path.join(dir, n));
        return Boolean(t) && typeof t === 'object' && Boolean(t.pinnedWorker) && t.pinnedWorker === claimant;
      });
      const names = [...stampedNames, ...pickClaimableTasks(dir, ownerId, { nodeId: ownerId }).filter((n) => !stampedNames.includes(n))];
      const list = [];
      for (const name of names) {
        const file = path.join(dir, name);
        const task = readJson(file);
        if (!task || typeof task !== 'object') continue;
        const taskId = name.replace(/\.json$/, '');
        if (seen.has(taskId)) continue;
        // isLendable runs the gates in the old inline order. The first three reasons (question, premium, not eligible) are recorded in skipped and come BEFORE seen.add:
        // an ineligible copy in a filtered dir must not shadow an eligible same-id record in a later, unfiltered dir. Premium is gated in every dir, filtered or not.
        const verdict = isLendable(task, { claimant, pipelineDir, filtered, domains: allowedDomains, sources: allowedSources, allowStacked: stackedAllowed, skipPremium, classes, stampedOnly });
        if (!verdict.ok && ['question-stays-on-primary', 'premium-skipped', 'not-eligible-for-node'].includes(verdict.reason)) {
          skipped.push({ taskId, reason: verdict.reason });
          continue;
        }
        seen.add(taskId);
        if (leasedIds.has(taskId)) continue; // leased (unexpired)
        if (!verdict.ok) {
          // Only a node that blocked it twice is recorded (another node or wok should try); pinned, stamped-only, dependsOn and class skips stay silent as before.
          if (verdict.reason === 'node-blocked-twice') skipped.push({ taskId, reason: 'node-blocked-twice' });
          continue;
        }
        const sticky = Boolean(task.stacked && task.stacked.branch && stickyBranches.has(task.stacked.branch));
        const stamped = Boolean(task.pinnedWorker) && task.pinnedWorker === claimant; // wok stamped this task for this node (src/node-stamp-task.js): it goes first
        list.push({ taskId, pipelineDir, task, sticky, stamped, rank: rankPriorityResolved(task), mtimeMs: mtimeOf(file) });
      }
      lists.push(list);
    }
  }

  // Global order across directories: sticky first, then rank priority, then mtime (see mergeCandidateLists).
  // Stable partition: tasks stamped for this claimant (pinnedWorker equals the claimant) come first, then every sticky candidate; merged order is kept within each group.
  const merged = mergeCandidateLists(lists);
  const candidates = [...merged.filter((c) => c.stamped), ...merged.filter((c) => !c.stamped && c.sticky), ...merged.filter((c) => !c.stamped && !c.sticky)];

  const remoteCache = new Map(); // one git call per pipeline dir per claim
  const remoteFor = (dir) => {
    if (!remoteCache.has(dir)) remoteCache.set(dir, readRemote(dir));
    return remoteCache.get(dir);
  };

  let heldSkips = 0;
  for (const c of candidates) {
    if (isHubBlocked(c.task, claimant, now, { leases: listLeases(env), readRecord, env })) {
      skipped.push({ taskId: c.taskId, reason: 'hub-blocked' });
      continue;
    }
    // requireRemote (the registry's /claim sets it): a node cannot clone a repo that has no origin URL, so such a task is skipped
    // BEFORE any lease is taken. Otherwise the claim would lease it, node-pull would refuse it, and the 1 h lease would be wasted.
    if (requireRemote && !remoteFor(repoRootOf(c.task, c.pipelineDir, env))) {
      skipped.push({ taskId: c.taskId, reason: 'no-remote' });
      continue;
    }
    if (held.includes(c.taskId) && !c.stamped) { // a task stamped for this node is offered anyway (see the header)
      skipped.push({ taskId: c.taskId, reason: 'node-holds-it' });
      heldSkips++;
      continue;
    }
    const stamped = leaseAndStamp(c.taskId, c.pipelineDir, claimant, { now, env });
    if (!stamped.ok) {
      skipped.push({ taskId: c.taskId, reason: stamped.reason }); // already-leased = lost the race to another claimer
      continue;
    }
    const { lease, record } = stamped;
    const repoRoot = repoRootOf(c.task, c.pipelineDir, env);
    const remoteUrl = remoteFor(repoRoot);
    // Handed-out copy only (the wok file above keeps dependsOn). The deps were verified satisfied on wok by the filter
    // above, so their ids are passed as dependsOnResolved, stamped with the same 'now' claimNext already uses.
    const { dependsOn, ...rest } = record;
    const verifiedIds = Array.isArray(dependsOn) ? dependsOn.slice() : [];
    const lent = { ...rest, leasedTo: claimant, dependsOnResolved: { ids: verifiedIds, checkedAt: now } };
    return { task: lent, lease, repo: { root: repoRoot, remoteUrl }, skipped, heldSkips };
  }
  return null;
}

// Named pull: lease exactly one task by id, only when isLendable says so. Never falls back to another task. Every null return comes before any write
// (leaseAndStamp is the first write). Does not use the dispatch-queue try counter.
function claimNamed(taskId, { nodeId = process.env.AGENT_MANAGER_NODE_ID, claimant = nodeId, classes, pipelineDirs = [], env = process.env, now = Date.now(), readRemote = readRemoteUrl, requireRemote = false, skipped = [] } = {}) {
  if (!claimant || typeof taskId !== 'string' || !taskId) return null;
  const found = findDispatchRecord(taskId, { pipelineDirs });
  if (!found) return null;
  const { pipelineDir, record } = found;
  if (record.leasedTo && record.leasedTo !== claimant) return null;
  if (listLeases(env).some((l) => l && l.taskId === taskId && l.state === 'lent' && Date.parse(l.expiresAt) > now)) return null;
  const stampedOnly = splitList(env.AGENT_MANAGER_NODE_STAMPED_ONLY).includes(claimant);
  const verdict = isLendable(record, {
    claimant, pipelineDir, filtered: new Set(filteredDirs(env)), domains: filterDomains(env), sources: filterSources(env),
    allowStacked: allowStackedFrom(env), skipPremium: skipPremiumFrom(env), classes, stampedOnly,
  });
  if (!verdict.ok) { skipped.push({ taskId, reason: verdict.reason }); return null; }
  if (nodeId) {
    if (countOutstandingLent(nodeId, now, env) >= resolveNodeCap(nodeId, env)) return null;
  }
  const readRecord = (id) => {
    for (const dir of pipelineDirs) {
      const f = findRecordFile(dir, id);
      if (f) return readJson(f);
    }
    return null;
  };
  if (isHubBlocked(record, claimant, now, { leases: listLeases(env), readRecord, env })) { skipped.push({ taskId, reason: 'hub-blocked' }); return null; }
  const repoRoot = repoRootOf(record, pipelineDir, env);
  const remoteUrl = readRemote(repoRoot);
  if (requireRemote && !remoteUrl) { skipped.push({ taskId, reason: 'no-remote' }); return null; }
  const stamped = leaseAndStamp(taskId, pipelineDir, claimant, { now, env });
  if (!stamped.ok) { skipped.push({ taskId, reason: stamped.reason }); return null; }
  const { dependsOn, ...rest } = stamped.record;
  const verifiedIds = Array.isArray(dependsOn) ? dependsOn.slice() : [];
  const lent = { ...rest, leasedTo: claimant, dependsOnResolved: { ids: verifiedIds, checkedAt: now } };
  return { task: lent, lease: stamped.lease, repo: { root: repoRoot, remoteUrl }, skipped, heldSkips: 0 };
}

module.exports = { claimNext, claimNamed, isLendable, MAX_DISPATCH_TRIES, eligibleForNode, filteredDirs, filterDomains, filterSources, allowStackedFrom, skipPremiumFrom };
