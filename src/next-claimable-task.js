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
const { readCriticalList, criticalRank, compareCriticalRank, clearIfTaskFinished, recordCriticalAudit } = require('./critical-state.js'); // the listed critical tasks/features: claimed before premium, in list order
const { rankForTask, compareFeatureBand, resolveFeatureSlug, rankForSlug, readRankMap } = require('./feature-rank.js'); // live slug -> integer rank from the Feature Forge rank map (FF-1)
const { lanePreferenceGraceMs } = require('./lib/lane-preference.js');
const { recordHubTierAudit, recordFeatureRankAudit, recordCloudCapAudit } = require('./lib/claim-audit.js');
const { taskMatchesScope, scopeSkipReason } = require('./lane-scope-filter.js'); // lane scope (FF-1/1b): predicate for projects + raisedFromPrefix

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

const PREFERRED_LANE_HEARTBEAT_FRESH_MS = 90 * 1000; // an idle lane heartbeats every tick (~30s)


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



// The note of a 'replaced-by' link that starts 'superseded by ' (written by the pipeline-ops hub worker when a hub's same-goal sibling merged), or null.
// A record carrying one is not claimed: the work is already merged elsewhere. Nothing is archived or moved; retiring stays the owner's call.
function supersededNote(task) {
  const links = task && Array.isArray(task.links) ? task.links : [];
  for (const l of links) {
    if (l && l.kind === 'replaced-by' && typeof l.note === 'string' && l.note.startsWith('superseded by ')) return l.note;
  }
  return null;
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


// Returns every filename in pendingDir this instance may claim, in claim-attempt order:
// tasks pinned to this instance first (oldest first), then everything else ranked by
// resolved source priority ascending, then mtime ascending. The caller
// (local-worker.sh) iterates this list attempting an atomic claim (mv -n) on each in
// turn, same as it did with the old inline script's output.
function pickClaimableTasks(pendingDir, instanceId, opts = {}) {
  // Pin-only mode (LOCAL_WORKER_PIN_ONLY=1): only return the lane's waiting pin, nothing else. Unpinned tasks are excluded in this mode.
  if (process.env.LOCAL_WORKER_PIN_ONLY === '1') {
    const { waitingOrWorkingPin } = require('./pinned-lane.js');
    const pin = waitingOrWorkingPin(instanceId, process.env);
    const name = pin && `${pin.taskId}.json`;   // same row shape as below: the worker asks withPremium, and a bare string read as 'undefined' (2026-12-20)
    return !pin ? [] : [opts.withPremium ? { name, premium: !!(readTaskSafe(path.join(pendingDir, name)).task || {}).premiumPriority } : name];
  }
  // The task files come through the RAM cache (queue-cache.js): a tick that finds the directory unchanged reads no task file. names() is [] for an
  // unreadable directory, like the readdir it replaces; with nothing listed nothing below could be returned or recorded, so stop here (this early return is an optimisation: the result is [] either way).
  const cache = openQueueCache(pendingDir);
  const names = cache.names();
  // Review queue (AGENT_MANAGER_LANE_DOES_REVIEW === 'true' only, read per call): <pipelineDir>/queue/review/ items join the candidate set, deduped by name
  // with pending winning. Nothing touches queue/review/ while the switch is off.
  // A script lane (provider 'script': src/lanes.js puts AGENT_MANAGER_LANE_PROVIDER=script in its env) never takes a review item, not even a pinned one: its
  // OLLAMA_URL is the service its script talks to (GPU broker, dashboard), not a model server, so every review vote failed 'Ollama HTTP 404' and the task was
  // blocked after 5 failures (2026-12-19, worker-tuner / worker-uiconf). Mirrors the guard in lane_take_review (scripts/agent-manager-common.sh).
  const scriptLane = process.env.AGENT_MANAGER_LANE_PROVIDER === 'script';
  const reviewOn = !scriptLane && process.env.AGENT_MANAGER_LANE_DOES_REVIEW === 'true';
  const reviewDir = path.join(pendingDir, '..', 'review'); // always resolve; we read pinned items from here regardless of the switch
  const reviewCache = reviewOn ? openQueueCache(reviewDir) : null; // an unreadable/missing directory lists as [] (same as pending/)
  const pendingSet = new Set(names);
  // When review is on: every non-pending review item joins the candidate set (existing behaviour).
  // When review is off: only items pinned to this instance are offered (a pinned review item is a one-shot "run this on this lane" even though the lane's review switch is down).
  let reviewNames = reviewOn ? reviewCache.names().filter((n) => !pendingSet.has(n)) : [];
  if (!scriptLane && !reviewOn && reviewNames.length === 0) {
    try {
      const reviewNamesRaw = reviewCache ? reviewCache.names() : fs.readdirSync(reviewDir).filter((n) => n.endsWith('.json'));
      for (const n of reviewNamesRaw) {
        if (pendingSet.has(n)) continue;
        const { task } = readTaskSafe(path.join(reviewDir, n));
        if (task && task.pinnedWorker === instanceId) reviewNames.push(n);
      }
    } catch (_) { /* unreadable review dir: no pinned review items to offer */ }
  }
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
  // The critical list (src/critical-state.js), read once per claim tick like the rank map. A finished item leaves the list here, on the tick that
  // notices, so nothing has to watch for it. opts.criticalState (one item, a list, or null) replaces the file for tests.
  // FF-17: the WHOLE list, not just its first item; each row gets the index of the listed item covering it. opts.criticalState may be one item or a list.
  const toList = (s) => (Array.isArray(s) ? s : (s ? [s] : []));
  let criticalList = opts.criticalState !== undefined ? toList(opts.criticalState) : readCriticalList(pipelineDir);
  // clearIfTaskFinished removes EVERY finished item from the file (its return value reports only on the item passed), so read the list again after it.
  if (criticalList.length && opts.criticalState === undefined) {
    clearIfTaskFinished(criticalList[0], pipelineDir, pipelineDir);
    criticalList = readCriticalList(pipelineDir);
  }
  const noHubKey = { rank: Infinity, createdAt: null };
  // AGENT_MANAGER_CRITICAL_BORROW_TICK=true (local-worker.sh sets it on the borrowed tick, borrow_critical_from_project): only tasks on the critical list are
  // claimable this tick, pinned ones included. Nothing critical waiting = nothing returned, so the borrowed tick ends and the lane's home tick runs.
  // Without the variable nothing here changes.
  const borrowOnly = process.env.AGENT_MANAGER_CRITICAL_BORROW_TICK === 'true';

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
  // Lane scope (FF-1/1b): how many tasks were skipped by the scope filter this tick.
  let scopeSkipCount = 0;
  // Held tasks: a task whose own hold is active (hold.active === true and hold.id === task.id) is skipped here, and its id is returned in skippedHeld.
  const skippedHeld = [];
  for (const { name, dir, src } of candidates) {
    const { task, mtimeMs } = readTaskCached(src, path.join(dir, name));
    const premium = !!(task && task.premiumPriority === true); // same test the shell side used to re-read every file for
    const pinnedWorker = task && task.pinnedWorker;
    if (pinnedWorker && pinnedWorker !== instanceId) continue; // pinned to another instance -- not a candidate for this one
    // Critical-borrow tick: a task not on the critical list is not claimable here, pinned or not (see borrowOnly above).
    if (borrowOnly && (!task || criticalRank(task, criticalList, { pipelineDir, cache: featureSlugCache }) === Infinity)) continue;
    // Hold check: a task whose own hold is active (hold.id names this task) is skipped. Predicate only skips; it never accepts a task.
    if (isOnHold(task)) { skippedHeld.push(task.id); continue; }
    if (!claimableOnNode(task, nodeId)) continue; // leased to another node, or unleased and this worker is not on the ledger owner
    const supNote = pinnedWorker === instanceId ? null : supersededNote(task);
    if (supNote) { // flagged superseded by a merged sibling: skipped like a record pinned elsewhere, and the skip says why
      if (typeof opts.onSkip === 'function') opts.onSkip({ name, dir, reason: supNote });
      continue;
    }
    if (pinnedWorker === instanceId) {
      pinned.push({ name, mtimeMs, premium, review: dir === reviewDir });
      continue;
    }

    // Lane scope (FF-1/1b): when opts.scopeLanes is set, only tasks matching the lane's
    // projects / raisedFromPrefix criteria are claimable. Scope applies to both pending and
    // review candidates. Pinned tasks (handled above) are exempt. A mismatch increments
    // scopeSkipCount and fires onSkip once per skipped task.
    const scopeLanes = opts.scopeLanes;
    const scopeRaisedFromPrefix = opts.raisedFromPrefix;
    const scopeProject = opts.project;
    if (scopeLanes && scopeLanes.length > 0 && (task && typeof task === 'object')) {
      const thisScopeLane = scopeLanes.find((l) => l && l.id === instanceId) || scopeLanes[0];
      if (thisScopeLane && (thisScopeLane.projects || thisScopeLane.raisedFromPrefix || scopeRaisedFromPrefix)) {
        if (!taskMatchesScope({ scopeLane: thisScopeLane, task, instanceId, raisedFromPrefix: scopeRaisedFromPrefix, project: scopeProject })) {
          if (typeof opts.onSkip === 'function') opts.onSkip({ name, dir, reason: scopeSkipReason({ scopeLane: thisScopeLane, task, raisedFromPrefix: scopeRaisedFromPrefix, project: scopeProject }) });
          scopeSkipCount += 1;
          continue;
        }
      }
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

    // Debrief gate (capability-debrief-bundle.js): once a source has a recorded capability debrief on this lane's model, its tasks are not claimed here
    // until that state entry is cleared. Reads the state file only on this claim call.
    if (task && thisLane && thisLane.model) {
      let debriefSource = null;
      try { debriefSource = resolveSourceName(task); } catch (_) { debriefSource = null; }
      if (debriefSource && require('./capability-debrief-bundle.js').isClusterDebriefed(debriefSource, thisLane.model, routing.instancesDir)) continue;
    }

    // A lane with a taskClasses allowlist (lanes.js; e.g. an 8 GB GPU given only small bounded sources) is only offered tasks of
    // those sources. Fail closed: a task whose source can't be resolved is not offered to a restricted lane. An operator pin to
    // this lane was handled above and bypasses this, same as it bypasses lane avoidance.
    // listedLanesOnly (derived_recheck, task-sources.js): a waiting task of a source registered with this flag is taken only by a lane whose own taskClasses
    // list names that source. A lane without a list, and a cloud lane, leave it pending. The probing exception below does not apply to it.
    if (task) {
      let listedName = null;
      try { listedName = resolveSourceName(task); } catch (_) { listedName = null; }
      const listedSrc = listedName ? getRegisteredSource(listedName) : null;
      if (listedSrc && listedSrc.listedLanesOnly === true && !(thisLane && Array.isArray(thisLane.taskClasses) && thisLane.taskClasses.includes(listedName))) continue;
    }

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
    const rowCriticalRank = criticalRank(task, criticalList, { pipelineDir, cache: featureSlugCache });   // index of the listed item covering it, or Infinity (FF-17)
    rankable.push({ name, id: (task && task.id) || name.replace(/\.json$/, ''), hubId: hubIdForTask(task), priority, naturalPriority, hubTier, mtimeMs, hubKey, premium, review: dir === reviewDir, criticalRank: rowCriticalRank, critical: rowCriticalRank !== Infinity, featureRank, featureSlug: resolveFeatureSlug(pipelineDir, task, featureSlugCache) });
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
    // Critical first (owner 2026-12-01: higher than premium). FF-17: by list position -- every row of listed item 1, then item 2's, ... -- so a listed
    // feature's tasks stay together. Among rows of one item the order below still applies. An empty list ranks every row Infinity: order unchanged.
    const byCritical = compareCriticalRank(a.criticalRank, b.criticalRank);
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
  if (rankable.length && rankable[0].critical) recordCriticalAudit(instancesDir, { taskId: rankable[0].id, lane: instanceId, critical: `${criticalList[rankable[0].criticalRank].type} ${criticalList[rankable[0].criticalRank].id}`, ahead: rankable.filter((r) => !r.critical && r.premium).length });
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
  // opts.withScopeSkipCount: when true, also returns { scopeSkipCount } alongside the list, so a caller can log how many tasks the scope filter dropped this tick.
  if (opts.withScopeSkipCount) {
    return { items: opts.withPremium ? ordered.map((r) => ({ name: r.name, premium: r.premium })) : ordered.map((r) => r.name), scopeSkipCount, skippedHeld };
  }
  return opts.withPremium ? ordered.map((r) => ({ name: r.name, premium: r.premium })) : ordered.map((r) => r.name);
}

// Single-winner convenience form. local-worker.sh itself uses pickClaimableTasks()
// directly (it claims as many pending items as fit in one tick, not just one); this
// exists for callers/tests that only care about "what would this instance claim next."
function pickNextPendingTask(pendingDir, instanceId) {
  // FF-26: the claim order goes through the manager's dependency-aware pick (src/manager-assign.js).
  const { pickAssignment } = require('./manager-assign.js');
  const rankedPending = pickClaimableTasks(pendingDir, instanceId).map((name) => {
    const { task } = readTaskSafe(path.join(pendingDir, name));
    return { taskId: name.replace(/\.json$/, ''), dependsOn: (task && task.dependsOn) || [] };
  });
  const pick = pickAssignment({ pipelineDir: path.join(pendingDir, '..', '..'), freeLane: instanceId, rankedPending });
  return pick ? `${pick.taskId}.json` : null;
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
function listAssignableTasks(queueDir, instanceId, opts = {}) {
  const out = [];
  const scopeLanes = opts.scopeLanes;
  const scopeRaisedFromPrefix = opts.raisedFromPrefix;

  const pendingDir = path.join(queueDir, 'pending');
  let pendingNames = [];
  try {
    pendingNames = fs.readdirSync(pendingDir).filter((f) => f.endsWith('.json'));
  } catch (_) { /* no pending/ dir yet */ }
  for (const name of pendingNames) {
    const { task } = readTaskSafe(path.join(pendingDir, name));
    if (!task) continue;
    // Lane scope (FF-1/1b): when opts.scopeLanes is set, only tasks matching the lane's
    // projects / raisedFromPrefix criteria are assignable. Pinned-to-this-instance tasks
    // are exempt (same rule as pickClaimableTasks).
    if (scopeLanes && scopeLanes.length > 0) {
      const thisScopeLane = scopeLanes.find((l) => l && l.id === instanceId) || scopeLanes[0];
      if (thisScopeLane && (thisScopeLane.projects || thisScopeLane.raisedFromPrefix || scopeRaisedFromPrefix)) {
        if (!taskMatchesScope({ scopeLane: thisScopeLane, task, instanceId, raisedFromPrefix: scopeRaisedFromPrefix, project: opts.project })) continue;
      }
    }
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
      if (scopeLanes && scopeLanes.length > 0) {
        const thisScopeLane = scopeLanes.find((l) => l && l.id === instanceId) || scopeLanes[0];
        if (thisScopeLane && (thisScopeLane.projects || thisScopeLane.raisedFromPrefix || scopeRaisedFromPrefix)) {
          if (!taskMatchesScope({ scopeLane: thisScopeLane, task, instanceId, raisedFromPrefix: scopeRaisedFromPrefix, project: opts.project })) continue;
        }
      }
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
    if (scopeLanes && scopeLanes.length > 0) {
      const thisScopeLane = scopeLanes.find((l) => l && l.id === instanceId) || scopeLanes[0];
      if (thisScopeLane && (thisScopeLane.projects || thisScopeLane.raisedFromPrefix || scopeRaisedFromPrefix)) {
        if (!taskMatchesScope({ scopeLane: thisScopeLane, task, instanceId, raisedFromPrefix: scopeRaisedFromPrefix, project: opts.project })) continue;
      }
    }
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

// A task's own active hold: set and released by the dashboard's hold routes (python/dashboard/routes/task.py). A hold that names another task does not count.
function isOnHold(task) {
  return Boolean(task && task.hold && task.hold.active === true && task.hold.id === task.id);
}

module.exports = { isOnHold, rankReason, listRankReasons, pickClaimableTasks, pickNextPendingTask, preferredLaneIsIdle, lanePreferenceGraceMs, listAssignableTasks, effectivePriority, rankPriorityOfTask, BOT_ADHOC_PRIORITY_PENALTY };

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
//
//   node next-claimable-task.js --list-rank-reasons <queueDir>
//     Prints a JSON object mapping each task id in queue/pending and queue/adhoc to
//     { featureSlug, featureRank, rankReason } -- the dashboard reads this to render
//     rank badges and rankReason tooltips beside each task.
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
  } else if (process.argv[2] === '--list-rank-reasons') {
    const [queueDir] = process.argv.slice(3);
    try {
      const reasons = listRankReasons(queueDir);
      process.stdout.write(JSON.stringify(reasons, null, 2));
    } catch (e) {
      process.stderr.write(`next-claimable-task --list-rank-reasons: ${e.message}\n`);
      process.exit(1);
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
