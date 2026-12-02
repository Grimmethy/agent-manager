'use strict';

const fs = require('fs');
const { sharedInstancesDir } = require('./instances-dir.js');
const path = require('path');
const { HUB_TIER_PRIORITY, isHubTierTask, hubIdForTask } = require('./hub-priority.js');
const { ROTATION_DEMOTED_PRIORITY, rotationDemoted, laneAvoided } = require('./premium-rotation.js');
const { openQueueCache, readTaskCached } = require('./queue-cache.js');
const { bandedPriority, readClaimBands } = require('./workflow-claim-order.js'); // AGENT_MANAGER_PRIORITY_MODE=group ranks by the authored group order; absent = the registered priority
const { effectivePriority, rankPriorityOfTask, loadSourceRegistry, readTaskSafe, BOT_ADHOC_PRIORITY_PENALTY } = require('./workflow-priority.js');
const { claimableOnNode } = require('./node-affinity.js'); // multi-node: a task lent to another node (leasedTo) is never claimed here
const { overCap } = require('./cloud-pass-cap.js'); // a cloud lane leaves a task that had its cap of implement passes
const { readCritical, isCritical, compareCritical, clearIfTaskFinished, recordCriticalAudit } = require('./critical-state.js'); // the one critical task or feature: claimed before premium
const { rankForTask, compareFeatureBand, resolveFeatureSlug, rankForSlug, readRankMap } = require('./feature-rank.js'); // live slug -> integer rank from the Feature Forge rank map (FF-1)
const { isPinWaiting, blockPin, unblockPin, readPin } = require('./pinned-lane.js'); // pin status: 'waiting' | 'blocked'

// Hub piece pattern: hubId matches HUB####-NN (e.g. HUB0001-01)
const HUB_PIECE_RE = /^HUB\d{4}-\d{2}$/;

// Extracted from scripts/local-worker.sh's inline claim-ranking script (the 2026-08-22
// priority+mtime fix) -- now one tested module instead of an untested `node -e` block in the
// shell script. There is no lane/tier filter any more (2026-09-19: lanes are one per GPU and every
// lane claims any task by priority); this module adds the operator "assign this task to this worker"
// override on top (2026-09-06, Grimmethy: "I need to be able to select the task I want
// each worker to run... this should override the automated system").
//
// `pinnedWorker` on a pending task's JSON, when present, is an explicit operator
// assignment (stamped by the dashboard's POST /api/instances/<id>/assign-task route):
// a task pinned to THIS instance always wins, skipping the priority
// sort entirely (that's the override); a task pinned to ANY OTHER instance is excluded
// from this instance's candidate list so a faster-polling lane can't steal it first.
//
// listAssignableTasks() (2026-09-07, Grimmethy after live-testing the above: "the only
// tasks I have access to... are pipeline debrief tasks. The task I want, autodecomp, is
// in drafting. I need access to the full list of available jobs, they should however be
// whats available for that specific worker type") backs the Workers tab's assign-task
// dropdown: pending/ alone is too narrow a candidate pool -- the task an operator wants
// to reassign is usually already claimed by some other lane -- so this also surfaces
// every OTHER lane's queue/drafting/ contents.

// Bot-vs-human adhoc sub-prioritization + the persistent "premium priority" pin
// (2026-09-07, Grimmethy: "Adhoc has bloomed immensely because of the brain dump entries
// being fed tangentially. It's lost its effectiveness as a sorting mechanism. We need to
// make sure that tasks that come from bot findings get sorted into a lower priority than
// human entered adhoc tasks... I'll need a way in app to be able to set that premium
// priority slot for any specific task. I am getting tired of manually selecting it for
// the worker queue every pass.").
//
// Root cause of the first half: EVERY task filed under queue/adhoc/ -- a human running
// queue-adhoc-task.js, a human clicking Brain Dump's "Process this now", brain_dump_sort's
// own fully-autonomous actionable-classification, file-decompose-to-hub.js's move
// children, product-spec-to-hub.js's section children, decompose-loop-autoroute.js's
// re-routed children -- all resolve to the SAME registered source name ('adhoc',
// task-source-registry.js's resolveSourceName()) and therefore the SAME static priority
// number (10, currently tied for the best in the whole registry). task-sources.js's own
// nextAdhocTask() loader force-overrides id/domain/source/title on every file it reads
// from queue/adhoc/ -- including whatever `source` a bot writer originally stamped
// (confirmed live: a file-decompose move child and an apply-group-a.js brain-dump-spawned
// task both come back source:'manual' regardless of what they were written with) -- so by
// the time a task reaches claim-ranking, there is no live signal left to tell a human's
// explicit ask apart from a bot's autonomous output. `humanQueued: true` is a NEW,
// top-level, opt-IN field stamped ONLY by the two genuinely human-initiated adhoc entry
// points (queue-adhoc-task.js's queueAdhocTask(), and app.py's api_brain_dump_prioritize
// -- a human clicking "Process this now" on a captured note, as opposed to
// brain_dump_sort's own automatic actionable-classification queueing the identical shape
// with no human decision about THIS specific task) -- everything else defaults to
// bot-originated without needing to name every current or future bot source. It survives
// every requeue path checked live (task-sources.js's nextAdhocTask spread, the
// needs-clarification /resolve route, reject-retry-check.js) because none of them strip
// unrecognized top-level fields.
//
// `premiumPriority: true` is a second, independent, OPERATOR-SET field (new
// POST /api/task-anywhere/<id>/premium-priority route) -- always sorts a task ahead of
// EVERY other task regardless of source or the bot/human split above, and (unlike
// pinnedWorker, which local-draft.js deletes the instant a task is claimed -- a
// deliberate one-shot override) is never auto-cleared, so it survives every retry/
// requeue cycle until the operator turns it off or the task reaches a terminal state and
// stops being read by this ranking at all. This is what actually closes "I am getting
// tired of manually selecting it every pass" -- pinnedWorker still exists for "run THIS
// on THAT specific lane right now"; premiumPriority is for "keep this at the front of
// the queue no matter which lane gets to it next, for as long as it takes."
//
// Lane preference (2026-09-20, Grimmethy: "I'd like the system to default to using the 3090 over the p40 in the
// event that there is only one task"). Every lane claims any pending task, so which lane got a lone task was
// whichever worker happened to tick first -- often the P40 (slower), while the 3090 sat idle. The FIRST lane in
// lanes.js (the host GPU) is the preferred one: a secondary lane leaves the top-ranked pending task for it while
// that lane is alive and idle. The reservation is time-boxed (AGENT_MANAGER_LANE_PREFERENCE_GRACE_SECS, default 120,
// 0 = off) so a preferred lane that is idle but can't actually claim (VRAM guard, yielding to ComfyUI) never strands
// work: once the task has waited the grace period the secondary lane takes it. Only the top task is held -- with
// two or more claimable, the extras still go to the secondary lane at once. Pinned tasks are never held.
const LANE_PREFERENCE_GRACE_SECS_DEFAULT = 120;
const PREFERRED_LANE_HEARTBEAT_FRESH_MS = 90 * 1000; // an idle lane heartbeats every tick (~30s)

function lanePreferenceGraceMs(env = process.env) {
  const raw = env.AGENT_MANAGER_LANE_PREFERENCE_GRACE_SECS;
  const secs = raw === undefined || raw === '' ? LANE_PREFERENCE_GRACE_SECS_DEFAULT : Number(raw);
  return Number.isFinite(secs) && secs > 0 ? secs * 1000 : 0;
}

// True when `instanceId` is a secondary lane and the preferred lane is alive and idle right now.
function preferredLaneIsIdle({ instanceId, instancesDir, lanes, now = Date.now() }) {
  if (!Array.isArray(lanes) || lanes.length < 2) return false;
  const preferred = lanes[0].id;
  if (preferred === instanceId || !lanes.some((l) => l.id === instanceId)) return false;
  try {
    const hb = JSON.parse(fs.readFileSync(path.join(instancesDir, `${preferred}.json`), 'utf8'));
    const age = now - Date.parse(hb.lastHeartbeat);
    return hb.status === 'idle' && Number.isFinite(age) && age >= 0 && age <= PREFERRED_LANE_HEARTBEAT_FRESH_MS;
  } catch (_) {
    return false; // no heartbeat / unreadable -- the preferred lane isn't provably available, don't hold anything for it
  }
}

// Audit trail for the hub tier (AGENTS.md "build for after-the-fact audit"): when the head-of-queue task is in the hub tier and a
// non-hub candidate would have outranked it by its natural priority, append one JSON line to <instances>/hub-tier-audit.log naming
// both. Written from the claim path, so a line identical (task + displaced task) to the previous one is skipped -- an idle-tick
// re-evaluation of the same queue must not grow the log. Best-effort: never affects claiming, and stdout (names only) is untouched.
function recordHubTierAudit(rankable, instancesDir) {
  try {
    const head = rankable[0];
    if (!head || !head.hubTier || head.priority !== HUB_TIER_PRIORITY) return;
    const displaced = rankable.slice(1).find((r) => !r.hubTier && r.naturalPriority < head.naturalPriority);
    if (!displaced) return;
    const file = path.join(instancesDir, 'hub-tier-audit.log');
    const entry = {
      ts: new Date().toISOString(), taskId: head.id, hubId: head.hubId, hubRank: head.hubKey.rank,
      naturalRank: head.naturalPriority, displacedTaskId: displaced.id, displacedRank: displaced.naturalPriority,
    };
    try {
      const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
      const last = JSON.parse(lines[lines.length - 1]);
      if (last.taskId === entry.taskId && last.displacedTaskId === entry.displacedTaskId) return;
    } catch (_) { /* no log yet / unreadable last line -- write */ }
    fs.mkdirSync(instancesDir, { recursive: true });
    fs.appendFileSync(file, JSON.stringify(entry) + '\n');
  } catch (_) { /* audit is best-effort */ }
}

// Audit trail for the feature-rank order (FF-1/1f), modelled on recordHubTierAudit: when the head of the queue is there BECAUSE of its feature rank
// (another task would be first under the same order without rank), append one JSON line to feature-rank-claim-audit.log in the instances dir. A line
// identical to the last one (same task, same displaced task) is not written again, so idle ticks do not grow the log. Best-effort: never affects claiming.
// (Its own file: feature-rank-audit.log already holds the rank map's state changes, written by src/feature-rank.js, with another row shape.)
// `withoutRank` is the comparator of before (priority, hub key, mtime); premium rows sort first in it too, so a premium head is never audited here.
function recordFeatureRankAudit(rankable, instancesDir, withoutRank) {
  try {
    const head = rankable[0];
    if (!head || head.featureRank === null || head.featureRank === undefined) return;
    const first = rankable.slice().sort(withoutRank)[0];
    if (!first || first.id === head.id) return;
    const file = path.join(instancesDir, 'feature-rank-claim-audit.log');
    const entry = {
      ts: new Date().toISOString(), taskId: head.id, featureSlug: head.featureSlug || null, rank: head.featureRank,
      displacedTaskId: first.id, displacedRank: first.featureRank === undefined ? null : first.featureRank, displacedPriority: first.priority,
    };
    try {
      const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
      const last = JSON.parse(lines[lines.length - 1]);
      if (last.taskId === entry.taskId && last.displacedTaskId === entry.displacedTaskId) return;
    } catch (_) { /* no log yet / unreadable last line -- write */ }
    fs.mkdirSync(instancesDir, { recursive: true });
    fs.appendFileSync(file, JSON.stringify(entry) + '\n');
  } catch (_) { /* audit is best-effort */ }
}

// Why a task stands where it does in the feature-rank order, as one short string for the dashboard. Pure.
//   premium                      it is premium: rank does not order it
//   rank 2 (slug)                its feature is ranked
//   rank not synced              it has a feature but there is no usable rank map (Feature Forge has not pushed one)
//   unranked (slug not ranked)   it has a feature the map does not list (a Done feature, or one below the pushed order)
//   unranked                     it belongs to no feature
function rankReason({ premium, featureSlug, featureRank, mapOk }) {
  if (premium) return 'premium';
  if (!featureSlug) return 'unranked';
  if (!mapOk) return 'rank not synced';
  if (typeof featureRank === 'number') return `rank ${featureRank} (${featureSlug})`;
  return `unranked (${featureSlug} not ranked)`;
}

// { <task id>: { featureSlug, featureRank, rankReason } } for every task in queue/pending and queue/adhoc: what the dashboard shows beside a task.
// A function of its own, NOT fields on listAssignableTasks rows: that row shape is the assign-task dropdown's API and its tests forbid added fields
// (the piece as filed asked for fields on the rows; this keeps the contract and gives the same facts by task id). Read-only; an unreadable folder is skipped.
function listRankReasons(queueDir) {
  const pipelineDir = path.join(queueDir, '..');
  const cache = new Map();
  const mapOk = readRankMap().ok === true;
  const out = {};
  for (const sub of ['pending', 'adhoc']) {
    let names = [];
    try { names = fs.readdirSync(path.join(queueDir, sub)).filter((f) => f.endsWith('.json')); } catch (_) { continue; }
    for (const name of names) {
      const { task } = readTaskSafe(path.join(queueDir, sub, name));
      if (!task) continue;
      const featureSlug = resolveFeatureSlug(pipelineDir, task, cache);
      const featureRank = featureSlug && mapOk ? rankForSlug(featureSlug) : null;
      out[task.id || name.replace(/\.json$/, '')] = { featureSlug, featureRank, rankReason: rankReason({ premium: !!task.premiumPriority, featureSlug, featureRank, mapOk }) };
    }
  }
  return out;
}

// One line in cloud-pass-cap-audit.log (instances dir) when a cloud lane leaves a task because of the pass cap; the same task and lane as the last line is
// not written again, so a lane that keeps seeing the task on idle ticks does not grow the log. Best-effort: never affects claiming.
function recordCloudCapAudit(instancesDir, entry) {
  try {
    const file = path.join(instancesDir, 'cloud-pass-cap-audit.log');
    try {
      const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
      const last = JSON.parse(lines[lines.length - 1]);
      if (last.taskId === entry.taskId && last.lane === entry.lane) return;
    } catch (_) { /* no log yet / unreadable last line -- write */ }
    fs.mkdirSync(instancesDir, { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
  } catch (_) { /* audit is best-effort */ }
}

// Returns every filename in pendingDir this instance may claim, in claim-attempt order:
// tasks pinned to this instance first (oldest first), then everything else ranked by
// resolved source priority ascending, then mtime ascending. The caller
// (local-worker.sh) iterates this list attempting an atomic claim (mv -n) on each in
// turn, same as it did with the old inline script's output.
// Try to claim a pinned task for this lane. Returns the task name if successful, null otherwise.
// Checks pin status ('waiting' | 'blocked'), handles hub pieces by matching hubId pattern.
// Falls through (returns null) if the pinned task cannot be claimed due to dependsOn or stacked grounding.
function tryClaimPinnedTask(pendingDir, instanceId) {
  // Determine the lane id for this instance. The instanceId is typically the lane id (e.g. 'worker-3090').
  // If the instanceId matches the lane pattern, use it directly.
  const laneId = instanceId;
  
  // Check if there's a waiting pin for this lane
  if (!isPinWaiting(laneId)) return null;
  
  // Read the pin record to get the task id
  const pin = readPin(laneId);
  if (!pin || pin.status !== 'waiting') return null;
  
  const taskId = pin.taskId;
  const pendingPath = path.join(pendingDir, `${taskId}.json`);
  
  // Read the task file
  let task = null;
  try {
    task = JSON.parse(fs.readFileSync(pendingPath, 'utf8'));
  } catch (_) {
    // Task file does not exist or is unreadable -- block the pin and fall through
    blockPin(laneId, 'task-not-found');
    return null;
  }
  
  // Check if the task still has pinnedWorker set to this lane
  if (!task || task.pinnedWorker !== laneId) return null;
  
  // Handle hub pieces: if the task has a hubId matching HUB####-NN, check if it's a hub piece
  const hubId = task.hubId || '';
  const isHubPiece = HUB_PIECE_RE.test(hubId);
  
  // If it's a hub piece, check if the hub is active and the task is still a valid child
  if (isHubPiece) {
    const pipelineDir = path.join(pendingDir, '..', '..');
    try {
      const hubRecordsDir = path.join(pipelineDir, 'queue', 'coordinating');
      if (fs.existsSync(hubRecordsDir)) {
        const hubFiles = fs.readdirSync(hubRecordsDir).filter((f) => f.endsWith('.json'));
        const hubFile = hubFiles.find((f) => {
          const hubIdFromName = f.replace(/\.json$/, '');
          return hubIdFromName === hubId;
        });
        if (!hubFile) return null; // hub no longer exists
      }
    } catch (_) {
      // If we can't verify the hub, proceed with claiming
    }
  }
  
  // Check dependsOn: if the task has unmet dependencies, skip and block the pin
  if (Array.isArray(task.dependsOn) && task.dependsOn.length > 0) {
    const depsBase = path.join(pendingDir, '..');
    const { isDependencySatisfied } = require('./task-sources.js');
    const unmet = task.dependsOn.find((dep) => !isDependencySatisfied(depsBase, dep));
    if (unmet !== undefined) {
      // Block the pin with reason: dependsOn-unmerged
      blockPin(laneId, 'dependsOn-unmerged');
      return null;
    }
  }
  
  // Check stacked grounding: if the task is already claimed by another lane, skip
  const draftingPath = path.join(pendingDir, '..', 'drafting', laneId, `${taskId}.json`);
  if (fs.existsSync(draftingPath)) {
    // Task is already in drafting for this lane -- should not happen, but handle gracefully
    return null;
  }
  
  // Check if the task is claimed by another lane
  const allLanes = [];
  try {
    const lanesModule = require('./lanes.js');
    const lanes = lanesModule.getLanes();
    if (Array.isArray(lanes)) {
      for (const l of lanes) {
        if (l.id !== laneId) {
          const otherDraftingPath = path.join(pendingDir, '..', 'drafting', l.id, `${taskId}.json`);
          if (fs.existsSync(otherDraftingPath)) {
            // Task is claimed by another lane -- block the pin and fall through
            blockPin(laneId, 'stacked-grounding');
            return null;
          }
        }
      }
    }
  } catch (_) {
    // If we can't check other lanes, proceed with claiming
  }
  
  // Task is claimable -- unblock the pin (in case it was previously blocked)
  try {
    unblockPin(laneId);
  } catch (_) {
    // Ignore unblock errors
  }
  
  return taskId;
}

function pickClaimableTasks(pendingDir, instanceId, opts = {}) {
  // Pin priority: if this lane has a waiting pin, attempt to claim the pinned task first.
  // Hub pieces (hubId matches HUB####-NN) are handled by matching the hubId pattern.
  // If the pinned task cannot be claimed due to dependsOn or stacked grounding, skip and fall through.
  const pinnedTaskName = tryClaimPinnedTask(pendingDir, instanceId);
  if (pinnedTaskName) return opts.withPremium ? [{ name: pinnedTaskName, premium: false }] : [pinnedTaskName];

  // The task files come through the RAM cache (queue-cache.js): a tick that finds the directory unchanged reads no task file. names() is [] for an
  // unreadable directory, like the readdir it replaces; with nothing listed nothing below could be returned or recorded, so stop here (this early return is an optimisation: the result is [] either way).
  const cache = openQueueCache(pendingDir);
  const names = cache.names();
  // Review queue (AGENT_MANAGER_LANE_DOES_REVIEW === 'true' only, read per call): <pipelineDir>/queue/review/ items join the candidate set, deduped by name
  // with pending winning. Nothing touches queue/review/ while the switch is off.
  const reviewOn = process.env.AGENT_MANAGER_LANE_DOES_REVIEW === 'true';
  const reviewDir = reviewOn ? path.join(pendingDir, '..', 'review') : null;
  const reviewCache = reviewOn ? openQueueCache(reviewDir) : null; // an unreadable/missing directory lists as [] (same as pending/)
  const pendingSet = new Set(names);
  const reviewNames = reviewOn ? reviewCache.names().filter((n) => !pendingSet.has(n)) : [];
  if (names.length === 0 && reviewNames.length === 0) return [];
  const candidates = [
    ...names.map((name) => ({ name, dir: pendingDir, src: cache })),
    ...reviewNames.map((name) => ({ name, dir: reviewDir, src: reviewCache })),
  ];

  // Side-effect requires: task-sources.js's registerTaskSource() calls populate
  // task-source-registry.js's registry as a load-time side effect -- must be required
  // before getRegisteredSource() can resolve anything (see local-worker.sh's own
  // comment on this same gotcha, confirmed live 2026-08-17: requiring model-provider.js
  // alone reported every source as 'low' every time).
  loadSourceRegistry();
  const { getRegisteredSource, resolveSourceName } = require('./task-source-registry.js');
  const { DEFAULT_HUB_ORDER } = require('./hub-priority.js');

  // <queue>/pending -> pipelineDir (hub-priority.js re-joins queue/coordinating itself).
  const pipelineDir = path.join(pendingDir, '..', '..');
  const hubKeyCache = new Map();
  const featureSlugCache = new Map(); // hub id -> featureSlug or null: each hub record is read once per tick (FF-1/1e)
  // The critical slot (src/critical-state.js), read once per claim tick like the rank map. A critical TASK that is finished frees the slot here, on
  // the tick that notices, so nothing has to watch for it. opts.criticalState (an object or null) replaces the file for tests.
  let criticalState = opts.criticalState !== undefined ? opts.criticalState : readCritical(pipelineDir);
  if (criticalState && opts.criticalState === undefined && clearIfTaskFinished(criticalState, pipelineDir, pipelineDir)) criticalState = null;
  const noHubKey = { rank: Infinity, createdAt: null };

  const { sourceEligibleHere, activeRepoIsCore } = require('./lib/source-scope.js');
  const coreActive = activeRepoIsCore();
  // Core gate: a scope:'core' source (a pipeline self-audit) audits agent-manager itself; on any other project it is not claimable,
  // even if one is already sitting in pending/ (src/lib/source-scope.js). Returns null (no state touched) when the candidate is blocked.
  // resolveSourceName() covers aliases (deadcode_triage -> unused_export). An unresolvable source is not gated.
  const coreGate = (t) => {
    if (!t) return true; // unreadable task -- not gated here
    try {
      const entry = getRegisteredSource(resolveSourceName(t));
      if (entry && entry.scope === 'core' && !sourceEligibleHere({ scope: 'core' }, coreActive)) return null;
    } catch (_) { /* unresolvable source -- not gated */ }
    return t;
  };
  // Lane avoidance (premium-rotation.js): how many lanes exist decides whether a task may skip one. 0 on any error = never skip.
  let laneCount = 0;
  // This instance's own lane definition, for the task-class allowlist below (null for a non-lane instance, or on any error = unrestricted).
  let thisLane = null;
  // The whole lane list, kept for the lane-avoidance check below (is there anywhere ELSE this task can go?). [] on any error = never avoid.
  let claimLanes = [];
  try {
    const allLanes = opts.lanes || require('./lanes.js').getLanes();
    claimLanes = allLanes;
    laneCount = allLanes.length;
    thisLane = allLanes.find((l) => l.id === instanceId) || null;
  } catch (_) { laneCount = 0; thisLane = null; claimLanes = []; }
  const capRouting = require('./capability-routing.js');
  const routing = {
    cfg: capRouting.routingConfig(),
    instancesDir: opts.instancesDir || sharedInstancesDir(pipelineDir),
    _rows: null,
    rows() { if (!this._rows) this._rows = opts.scorecard || capRouting.cachedScorecard(pipelineDir, this.cfg); return this._rows; },
  };
  let probesOffered = 0;
  // Node this worker runs on (multi-node): opts.nodeId wins; absent = the AGENT_MANAGER_NODE_ID env, so existing callers behave the same.
  const nodeId = opts.nodeId !== undefined ? opts.nodeId : process.env.AGENT_MANAGER_NODE_ID;
  const pinned = [];
  const rankable = [];
  // Self-review exclusion (opts.laneCount >= 2 only): a review item drafted by this instance is not offered back to it.
  const selfReviewLaneCount = typeof opts.laneCount === 'number' ? opts.laneCount : 0;
  for (const { name, dir, src } of candidates) {
    const { task, mtimeMs } = readTaskCached(src, path.join(dir, name));
    const premium = !!(task && task.premiumPriority === true); // same test the shell side used to re-read every file for
    const pinnedWorker = task && task.pinnedWorker;
    if (pinnedWorker && pinnedWorker !== instanceId) continue; // pinned to another instance -- not a candidate for this one
    if (!claimableOnNode(task, nodeId)) continue; // leased to another node, or unleased and this worker is not on the ledger owner
    // Self-review exclusion: a queue/review/ item this instance drafted is not offered back to it when there are 2+ lanes. Pinned-to-this-instance items and unstamped items are kept.
    if (dir === reviewDir && selfReviewLaneCount >= 2 && pinnedWorker !== instanceId && task && typeof task.draftedBy === 'string' && task.draftedBy !== '' && task.draftedBy === instanceId) {
      if (typeof opts.onSkip === 'function') opts.onSkip({ name, dir, reason: 'self-review-excluded' });
      continue;
    }
    if (pinnedWorker === instanceId) {
      pinned.push({ name, mtimeMs, premium, review: dir === reviewDir });
      continue;
    }

    // Core gate runs before lane avoidance / reservation (auditReservation writes), so a blocked core task causes no state write.
    // An explicit operator pin (handled above) still wins.
    if (coreGate(task) === null) continue;

    // A task that degenerated on THIS lane (task.avoidLanes, stamped by reject-retry-check.js) is left to another lane while one exists.
    // An explicit pin to this lane was handled above and still wins.
    // The skip only holds while another lane exists that is not avoided, is allowed this task's source and is alive (premium-rotation.js laneAvoided ctx),
    // so avoidance can never leave a task that no lane will claim. The source and heartbeat lookups only happen for a task that actually names this lane.
    if (task && Array.isArray(task.avoidLanes) && task.avoidLanes.includes(instanceId)) {
      let avoidSource = null;
      try { avoidSource = resolveSourceName(task); } catch (_) { avoidSource = null; }
      // "Alive" here means "not known to be down": a lane whose heartbeat file exists but is stale or flagged degraded is down; a lane that has never written a
      // heartbeat is unknown, and unknown counts as a place the task can go (avoidance still steers it there). Only evidence of death strands nothing.
      const avoidAlive = (id) => {
        if (opts.laneAlive) return opts.laneAlive(id);
        if (!fs.existsSync(path.join(routing.instancesDir, `${id}.json`))) return true;
        return capRouting.laneAliveFromHeartbeat(routing.instancesDir, id);
      };
      const avoidCtx = { lanes: claimLanes, source: avoidSource, alive: avoidAlive };
      if (laneAvoided(task, instanceId, laneCount, process.env, avoidCtx)) continue;
    }

    // Cloud pass cap (src/cloud-pass-cap.js): a CLOUD lane leaves a task that already had its cap of implement passes without a merged result. The task is
    // not moved or changed: a local lane can still take it. Like lane avoidance, the skip only holds while a lane that is not a cloud lane exists, so the
    // cap can never leave a task that nobody will claim. An explicit pin to this lane was handled above and still wins.
    if (task && thisLane && thisLane.cloud === true) {
      const capState = overCap({ task, lane: thisLane, env: process.env });
      if (capState.over && claimLanes.some((l) => l && l.cloud !== true && l.id !== instanceId)) {
        recordCloudCapAudit(routing.instancesDir, { taskId: task.id || name.replace(/\.json$/, ''), lane: instanceId, passes: capState.passes, cap: capState.cap });
        continue;
      }
    }

    // A lane with a taskClasses allowlist (lanes.js; e.g. an 8 GB GPU given only small bounded sources) is only offered tasks of
    // those sources. Fail closed: a task whose source can't be resolved is not offered to a restricted lane. An operator pin to
    // this lane was handled above and bypasses this, same as it bypasses lane avoidance.
    if (task && thisLane && Array.isArray(thisLane.taskClasses)) {
      let sourceName = null;
      try { sourceName = resolveSourceName(task); } catch (_) { sourceName = null; }
      if (!require('./lanes.js').laneAllowsSource(thisLane, sourceName)) {
        // Probing (capability-routing.js): outside its allowlist, a small lane is still offered a deterministic fraction of eligible tasks of
        // sources it has not proven. Shadow mode only logs; enforce lets ONE probe through per call.
        let probe = false;
        if (routing.cfg.mode !== 'off') {
          try {
            probe = capRouting.probeSelected({ task, source: sourceName, registered: getRegisteredSource(sourceName), lane: thisLane, lanes: opts.lanes || require('./lanes.js').getLanes(), rows: routing.rows(), cfg: routing.cfg, degraded: opts.laneDegraded ? opts.laneDegraded(thisLane.id) : require('./lane-health.js').laneDegraded(routing.instancesDir, thisLane.id) });
          } catch (_) { probe = false; }
        }
        if (!probe) continue;
        capRouting.auditReservation(pipelineDir, routing.instancesDir, {
          mode: routing.cfg.mode, action: routing.cfg.mode === 'enforce' ? 'probe' : 'would-probe', taskId: task.id || name, source: sourceName, lane: thisLane.id, holder: thisLane.id, evidence: 'probe',
        });
        if (routing.cfg.mode !== 'enforce' || probesOffered >= 1) continue;
        probesOffered += 1;
      }
    }

    // Capability routing (src/capability-routing.js): a lane leaves a task to a lower-tier lane that has proven itself on its source, for a
    // bounded grace. Shadow mode (default) only logs the decision. Human-queued / premium tasks and tasks that already failed on the
    // holder (avoidLanes) are never held.
    if (task && thisLane && routing.cfg.mode !== 'off' && !task.humanQueued && !task.premiumPriority) {
      let srcName = null;
      try { srcName = resolveSourceName(task); } catch (_) { srcName = null; }
      const allLanes = opts.lanes || (() => { try { return require('./lanes.js').getLanes(); } catch (_) { return []; } })();
      const decision = require('./capability-routing.js').decideReservation({
        source: srcName, thisLane, lanes: allLanes, rows: routing.rows(), ageMs: (opts.now !== undefined ? opts.now : Date.now()) - mtimeMs, cfg: routing.cfg,
        isAlive: (id) => (opts.laneAlive ? opts.laneAlive(id) : require('./capability-routing.js').laneAliveFromHeartbeat(routing.instancesDir, id)),
        avoided: (id) => laneAvoided(task, id, allLanes.length),
        probing: (l) => capRouting.probeSelected({ task, source: srcName, registered: getRegisteredSource(srcName), lane: l, lanes: allLanes, rows: routing.rows(), cfg: routing.cfg }),
        isIdle: (id) => (opts.laneIdle ? opts.laneIdle(id) : capRouting.laneIdleFromHeartbeat(routing.instancesDir, id)),
      });
      if (decision) {
        require('./capability-routing.js').auditReservation(pipelineDir, routing.instancesDir, {
          mode: routing.cfg.mode, action: routing.cfg.mode === 'enforce' ? 'held' : 'would-hold', taskId: task.id || name, source: srcName, lane: thisLane.id,
          holder: decision.holder, evidence: decision.evidence,
        });
        if (routing.cfg.mode === 'enforce') continue;
      }
    }

    // Within one source-priority band, order a live hub's children by their owning hub's
    // key (explicit hubPriority asc, then hub createdAt asc) so this path can't contradict
    // nextAdhocTask()'s hub ordering -- same "the two must never disagree" discipline this
    // file's own header already documents for the tier split. Non-hub tasks get noHubKey
    // (rank Infinity), so hub children sort ahead of unrelated work at the same priority.
    // Resolved through the task's own registered source's `hubOrder` hook (S1 of the
    // hub-tasks extraction, 2026-09-23; same derived_task-carries-domain-adhoc special case
    // rankPriorityOfTask above already needs, so a derived_task-specific override stays
    // reachable), falling back to hub-priority.js's default bundle -- today's behaviour --
    // when a registration hasn't declared one.
    const registeredName = task && task.source === 'derived_task' ? 'derived_task' : (task ? resolveSourceName(task) : null);
    const registered = registeredName ? getRegisteredSource(registeredName) : null;
    const hubOrder = (registered && registered.hubOrder) || DEFAULT_HUB_ORDER;
    const oc = task ? hubOrder.orderCandidate(pipelineDir, task, hubKeyCache) : null;
    const hk = oc ? oc.hubKey : { isHubChild: false };
    const hubKey = hk.isHubChild ? { rank: hk.rank, createdAt: hk.createdAt, remaining: hk.remaining } : noHubKey;
    const hubTier = !!(oc && oc.isHubWork);
    const rankedPriority = rankPriorityOfTask(task, { hubTier });
    // A premium task that keeps getting blocked rotates behind fresh premium work, but still ahead of the hub tier and everything else.
    const priority = (rankedPriority === -Infinity && rotationDemoted(task)) ? ROTATION_DEMOTED_PRIORITY : rankedPriority;
    const naturalPriority = hubTier ? rankPriorityOfTask(task, { hubTier: false }) : priority;
    // Feature rank (FF-1): look up the task's slug in the live rank map; null when absent (task has no slug, or the map is unreadable/missing/empty).
    // A row that lands in band 1 (ranked) must have a non-null featureRank; band 0 (premium) and band 2 (unranked) carry rank null too.
    const featureRank = rankForTask(task, undefined, { pipelineDir, cache: featureSlugCache });   // a hub piece takes its hub's slug (FF-1/1e)
    rankable.push({ name, id: (task && task.id) || name.replace(/\.json$/, ''), hubId: hubIdForTask(task), priority, naturalPriority, hubTier, mtimeMs, hubKey, premium, review: dir === reviewDir, critical: isCritical(task, criticalState, { pipelineDir, cache: featureSlugCache }), featureRank, featureSlug: resolveFeatureSlug(pipelineDir, task, featureSlugCache) });
  }

  pinned.sort((a, b) => a.mtimeMs - b.mtimeMs);
  // Comparator itself stays on the DEFAULT bundle's compareKeys: this is a single global
  // sort across tasks that may resolve to different sources, and every source's hub records
  // share the same kernel/shape today, so there is exactly one meaningful way to compare a
  // { rank, createdAt } pair regardless of which registration produced it. A per-task
  // compareKeys override would only make sense once a hub-tasks plugin can register a
  // genuinely different record shape -- not needed by S1.
  //
  // FF-1: band first (premium > ranked > unranked), then featureRank ascending inside band 1,
  // then the existing order (priority asc, hubKey, mtimeMs asc). Band 0 = premium (priority === -Infinity or ROTATION_DEMOTED_PRIORITY),
  // band 1 = ranked (featureRank not null), band 2 = unranked (featureRank null but not premium).
  // When the rank map is not ok every row is unranked, so the order is exactly today's order and nothing throws.
  const withoutRank = (a, b) => (a.priority - b.priority) || DEFAULT_HUB_ORDER.compareKeys(a.hubKey, b.hubKey) || (a.mtimeMs - b.mtimeMs);
  rankable.sort((a, b) => {
    // Critical first (owner 2026-12-01: higher than premium; one task or feature at a time). Among critical rows the order below still applies.
    const byCritical = compareCritical(a.critical, b.critical);
    if (byCritical !== 0) return byCritical;
    // The band rule itself lives in src/feature-rank.js (compareFeatureBand), shared with nextAdhocLikeTask in src/task-sources.js.
    const isPremium = (r) => r.priority === -Infinity || r.priority === ROTATION_DEMOTED_PRIORITY;
    const byBand = compareFeatureBand({ premium: isPremium(a), rank: a.featureRank }, { premium: isPremium(b), rank: b.featureRank });
    if (byBand !== 0) return byBand;
    // Review-first within the band: a queue/review/ candidate ahead of a queue/pending/ one (feature rank above still decides across bands).
    const byReview = (b.review ? 1 : 0) - (a.review ? 1 : 0);
    if (byReview !== 0) return byReview;
    return withoutRank(a, b);
  });
  const instancesDir = opts.instancesDir || sharedInstancesDir(pipelineDir);
  recordHubTierAudit(rankable, instancesDir);
  recordFeatureRankAudit(rankable, instancesDir, withoutRank);
  if (rankable.length && rankable[0].critical) recordCriticalAudit(instancesDir, { taskId: rankable[0].id, lane: instanceId, critical: `${criticalState.type} ${criticalState.id}`, ahead: rankable.filter((r) => !r.critical && r.premium).length });
  // Leave the top-ranked task for an idle preferred lane (see lanePreferenceGraceMs above), while it is still fresh.
  const now = opts.now !== undefined ? opts.now : Date.now();
  const graceMs = opts.graceMs !== undefined ? opts.graceMs : lanePreferenceGraceMs();
  if (graceMs > 0 && rankable.length > 0 && (now - rankable[0].mtimeMs) < graceMs) {
    let lanes = opts.lanes;
    if (!lanes) { try { lanes = require('./lanes.js').getLanes(); } catch (_) { lanes = []; } }
    if (preferredLaneIsIdle({ instanceId, instancesDir, lanes, now })) rankable.shift();
  }
  cache.save();
  if (reviewCache) reviewCache.save();
  const ordered = [...pinned, ...rankable];
  // opts.withPremium: rows { name, premium } instead of names, so a caller that wants only the premium tasks (a premium-only borrowed tick) needs no second read of every file.
  return opts.withPremium ? ordered.map((r) => ({ name: r.name, premium: r.premium })) : ordered.map((r) => r.name);
}

// Single-winner convenience form. local-worker.sh itself uses pickClaimableTasks()
// directly (it claims as many pending items as fit in one tick, not just one); this
// exists for callers/tests that only care about "what would this instance claim next."
function pickNextPendingTask(pendingDir, instanceId) {
  const [first] = pickClaimableTasks(pendingDir, instanceId);
  return first || null;
}

// The Workers tab's "assign a task to this worker" dropdown (2026-09-06/07, Grimmethy:
// "I need access to the full list of available jobs, they should however be whats
// available for that specific worker type"). pickClaimableTasks() alone isn't enough for
// this: it only looks at queue/pending/, but the task an operator actually wants to
// reassign is usually already claimed -- sitting in some OTHER lane's
// queue/drafting/<lane>/ (either actively running there, or just queued as that lane's
// own backlog; local-worker.sh processes several leftover drafting items per tick before
// claiming anything new). This lists BOTH: pending/ candidates (same tier filter
// pickClaimableTasks applies) plus every OTHER lane's drafting/ contents (never this
// instance's own -- reassigning a task to the lane already running it is a pure no-op
// the assign route already short-circuits, no point cluttering the list with it), each
// tagged with `location` so the dashboard can label a stolen in-flight task distinctly
// from idle pending work.
function listAssignableTasks(queueDir, instanceId) {
  const out = [];

  const pendingDir = path.join(queueDir, 'pending');
  let pendingNames = [];
  try {
    pendingNames = fs.readdirSync(pendingDir).filter((f) => f.endsWith('.json'));
  } catch (_) { /* no pending/ dir yet */ }
  for (const name of pendingNames) {
    const { task } = readTaskSafe(path.join(pendingDir, name));
    if (!task) continue;
    // 2026-09-07, Grimmethy after finding the SAME task in worker-reasoning's list but
    // not worker-reasoning-p40's: "why do the 2 reasoning workers have different lists?
    // they really should share the same task list." A pin to one lane used to EXCLUDE a
    // task from every sibling lane's browsing list entirely -- correct for
    // pickClaimableTasks() (the real claim loop, where excluding it prevents a second
    // lane racing to steal it away from the one it's pinned to), wrong here: an operator
    // browsing worker-reasoning-p40's dropdown has no way to even discover a task that's
    // currently pinned to worker-reasoning, even though picking it here is a completely
    // legitimate "actually, reassign it to THIS lane instead" action the assign-task
    // route already supports (it just re-pins). List it for every tier-matching lane
    // either way; only tag it (pinnedTo) so the dashboard can show which lane currently
    // has first claim on it, same spirit as the drafting-elsewhere `location` tag below.
    out.push({
      id: task.id || name.replace(/\.json$/, ''),
      title: task.title || null,
      source: task.source || null,
      location: 'pending',
      pinnedTo: (task.pinnedWorker && task.pinnedWorker !== instanceId) ? task.pinnedWorker : null,
      premiumPriority: !!task.premiumPriority,
    });
  }

  const draftingDir = path.join(queueDir, 'drafting');
  let lanes = [];
  try {
    lanes = fs.readdirSync(draftingDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name !== instanceId)
      .map((e) => e.name);
  } catch (_) { /* no drafting/ dir yet */ }
  for (const lane of lanes) {
    const laneDir = path.join(draftingDir, lane);
    let names = [];
    try {
      names = fs.readdirSync(laneDir).filter((f) => f.endsWith('.json'));
    } catch (_) { continue; }
    for (const name of names) {
      const { task } = readTaskSafe(path.join(laneDir, name));
      if (!task) continue;
      out.push({
        id: task.id || name.replace(/\.json$/, ''),
        title: task.title || null,
        source: task.source || null,
        location: `drafting:${lane}`,
        premiumPriority: !!task.premiumPriority,
      });
    }
  }

  // queue/adhoc/ (2026-09-08, Grimmethy: "I also can't see the target when I try to
  // select it in the workers task select field" -- root-caused live: this function only
  // ever scanned pending/ and other lanes' drafting/, never adhoc/ itself, even though
  // adhoc/ is the single highest-volume holding pen in the whole pipeline (task-sources.js's
  // nextAdhocTask() reads a candidate from here on demand rather than a file ever being
  // written into pending/ for it) -- so nothing living there could ever show up in the
  // assign-task dropdown, decompose children included. Same tier filter, same shape as the
  // pending/ block above; sorted premiumPriority-first to match nextAdhocTask()'s own
  // now-fixed sort so the dropdown's ordering doesn't silently disagree with what the
  // automatic claim path would actually pick next.
  const adhocDir = path.join(queueDir, 'adhoc');
  let adhocNames = [];
  try {
    adhocNames = fs.readdirSync(adhocDir).filter((f) => f.endsWith('.json'));
  } catch (_) { /* no adhoc/ dir yet */ }
  const adhocRows = [];
  const pipelineDir = path.join(queueDir, '..');
  const hubKeyCache = new Map();
  const hubTierIds = new Set(); // kept off the row itself: the row shape is the assign-task dropdown's API
  for (const name of adhocNames) {
    const { task } = readTaskSafe(path.join(adhocDir, name));
    if (!task) continue;
    if (isHubTierTask(pipelineDir, task, hubKeyCache)) hubTierIds.add(task.id || name.replace(/\.json$/, ''));
    adhocRows.push({
      id: task.id || name.replace(/\.json$/, ''),
      title: task.title || null,
      source: task.source || null,
      location: 'adhoc',
      pinnedTo: (task.pinnedWorker && task.pinnedWorker !== instanceId) ? task.pinnedWorker : null,
      premiumPriority: !!task.premiumPriority,
    });
  }
  // premium, then hub tier, then the rest (Array#sort is stable, so the directory order survives within each band).
  const bandOf = (r) => (r.premiumPriority ? 0 : (hubTierIds.has(r.id) ? 1 : 2));
  adhocRows.sort((a, b) => bandOf(a) - bandOf(b));
  out.push(...adhocRows);

  return out;
}

module.exports = { rankReason, listRankReasons, pickClaimableTasks, pickNextPendingTask, preferredLaneIsIdle, lanePreferenceGraceMs, listAssignableTasks, effectivePriority, rankPriorityOfTask, BOT_ADHOC_PRIORITY_PENALTY };

// --- CLI --------------------------------------------------------------------------
// Two modes:
//
//   node next-claimable-task.js <pendingDir> <instanceId>
//     Prints one claimable filename per line, in claim-attempt order (same contract the
//     removed inline `node -e` script had) -- local-worker.sh consumes this via
//     `while IFS= read -r name; do items+=("$name"); done < <(node ...)`.
//
//   node next-claimable-task.js --list-assignable <queueDir> <instanceId>
//     Prints a single JSON array of {id, title, source, location} to stdout -- the
//     dashboard (python/dashboard/app.py's GET /api/instances/<id>/assignable-tasks)
//     shells out to this exactly the way it already shells out to
//     scripts/gpu-arbiter-cli.js for gpu-arbiter.js logic, so the ranking can never
//     drift between the two languages.
if (require.main === module) {
  if (process.argv[2] === '--list-assignable') {
    const [queueDir, instanceId] = process.argv.slice(3);
    try {
      const items = listAssignableTasks(queueDir, instanceId);
      process.stdout.write(JSON.stringify(items));
    } catch (e) {
      process.stderr.write(`next-claimable-task --list-assignable: ${e.message}\n`);
      process.stdout.write('[]');
    }
  } else {
    // --with-premium prints `name<TAB>1|0` per line (1 = premiumPriority), in the same order; without it the output is the plain names, as always.
    const withPremium = process.argv.includes('--with-premium');
    const [pendingDir, instanceId] = process.argv.slice(2).filter((a) => a !== '--with-premium');
    try {
      const items = pickClaimableTasks(pendingDir, instanceId, { withPremium });
      for (const item of items) console.log(withPremium ? `${item.name}\t${item.premium ? 1 : 0}` : item);
    } catch (e) {
      // Best-effort, matching the removed inline script's own catch-and-fall-through --
      // caller already handles an empty listing safely.
    }
  }
}
