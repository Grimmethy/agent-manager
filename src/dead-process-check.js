'use strict';

// Dead-process detection: decides which pipeline daemon instances (by their instances/*.json
// heartbeat file) look dead and need restarting. Port of queue-watchdog.ps1's
// Invoke-DeadProcessCheck DECISION logic only -- the actual OS-level kill/restart/pidfile
// bookkeeping stays in bash (queue-watcher.sh), matching how the rest of this pipeline
// splits "decide" (Node, easy JSON/logic) from "do" (bash, native process control) --
// same division apply-task.sh/apply-task.js already use.
//
// Not ported from the reference: the stray-process reaper (Invoke-StrayProcessReap) --
// that targets Windows-specific failure modes (a lingering `powershell.exe -NoExit` host
// surviving its own script's crash, orphaned `llama-server.exe` VRAM squatters after a
// killed Ollama server) that don't have a direct Linux equivalent in how these bash
// daemons or the systemd-managed Ollama service actually fail here.
//
// CLI: node dead-process-check.js
// Writes newline-delimited JSON to stdout, one action object per line (easier for
// queue-watcher.sh to iterate than a single JSON array would be):
//   { instanceId, pid, action: 'restart'|'restart-after-kill'|'start-missing'|'flag', reason, script, args, pidfileName }
// 'start-missing': a lane or reviewer daemon that lanes.json / the lane env defines but that has no heartbeat file at all (see startMissingActions).
// 'flag' means "looks dead but no restart rule matches this instanceId" -- log only.
// ── Design context: Celery analogy (2026-09-07, brain-dump research finding) ──
// Celery separates two liveness signals that this file conflates into one
// "is the process alive?" question:
//   (a) Broker-level heartbeat (AMQP/RabbitMQ TCP keepalive) → detects a dead
//       WORKER; the broker redelivers that worker's unacked tasks.
//       ≈ this file's stale-heartbeat / zombie-threshold checks.
//   (b) Visibility timeout (SQS 30 min, Redis 1 hr) → blindly redelivers a task
//       if it goes unacked for that long, with NO liveness probe of whether the
//       task is still being worked.
//       ≈ agent-manager has NO equivalent. A live worker that hangs mid-task is
//       never re-claimed; the task is stuck until the worker process itself dies.
// The Celery visibility timeout is a blunt instrument for exactly this per-claim
// gap, not a solved pattern. Do not "fix" the per-claim gap by copying it without
// first solving the false-redelivery problem it introduces.

const fs = require('fs');
const { sharedInstancesDir } = require('./instances-dir.js');
const { laneById, isSlowLane, reviewerLanes, getLanes, registryProblem } = require('./lanes.js');
const { reconcileLanes } = require('./lane-reconcile.js');
const { logPipelineEvent } = require('./pipeline-history.js');
const os = require('os');
const path = require('path');
const { getConfig } = require('./config.js');
const { STALE_HEARTBEAT_SECONDS, WORKER_ZOMBIE_THRESHOLD_SECONDS } = require('./heartbeat-thresholds.js');

// 2026-09-11 (screaminggoatclubmt, "p40 is entirely blocked by ollama timeouts"): paired
// with local-client.js's P40_PER_CALL_TIMEOUT_CEILING_MS (900s, a deliberate exception to
// the 2026-07-19 5-minute-ceiling doctrine for this one categorically slower, physically
// isolated endpoint -- see that file's own comment). Raising a lane's per-call ceiling
// without raising its zombie threshold in lockstep reintroduces the exact SIGKILL-loop
// failure mode documented above for the 240s case: draft's 4-call chain at 900s/call is
// 3600s worst case, well past the general 1680s threshold, so the watchdog would kill a
// legitimately still-generating P40 worker mid-call. Same slack-margin discipline as the
// general value (+240s), applied only to the two P40 instanceIds.
const WORKER_ZOMBIE_THRESHOLD_SECONDS_SLOW = 3840; // 64 min -- 4*900s draft chain (3600s) + 240s slack, mirrors the general value's own margin.
// 2026-10-17: the long threshold now applies to every lane marked `slow` in src/lanes.js (isSlowLane; worker-p40 always counts), not just worker-p40.
const RESTART_COOLDOWN_SECONDS = 120; // don't re-restart the same instanceId again this soon -- a fresh replacement's own first heartbeat can take a moment to land.

// instanceId -> { script, args, pidfileName, env? }. A worker lane restarts EXACTLY as launch.sh
// would start it because both read the same lane definition (src/lanes.js: one lane per GPU,
// each with its own Ollama env, e.g. worker-p40 -> the passthrough VM's OLLAMA_URL/LOCAL_MODEL).
// This used to mirror launch.sh's hard-coded start_bg() calls by hand, which drifted twice: a
// watchdog-restarted worker-p40 ran on the HOST's model and fought the host lanes for the wrong
// GPU's lock (2026-09-07), and a deliberately disabled P40 lane was restarted as a local-GPU
// worker. An id that is not a currently-defined lane -- a legacy name (worker-1, worker-reasoning,
// worker-reasoning-p40) or a lane whose GPU isn't configured -- gets NO restart rule.
function restartTargetFor(instanceId, env = process.env) {
  if (instanceId.startsWith('worker-')) {
    const lane = laneById(instanceId, env);
    if (!lane || lane.oneShot) return null;   // a one-shot lane is started by its own runner (pin-only); a restart from here ran without that (2026-12-20)
    const hasEnv = Object.keys(lane.env).length > 0;
    return { script: 'local-worker.sh', args: [instanceId], pidfileName: `${instanceId}.pid`, ...(hasEnv ? { env: lane.env } : {}) };
  }
  if (instanceId === 'reviewer') {
    return { script: 'review-runner.sh', args: ['reviewer'], pidfileName: 'review-runner.pid' };
  }
  if (instanceId.startsWith('reviewer-')) {
    // An extra review daemon on a lane that opted in (src/lanes.js `reviewer`): restarts with that lane's Ollama env, exactly as launch.sh starts it.
    const found = reviewerLanes(env).find((r) => r.reviewerId === instanceId);
    if (!found) return null;
    const hasEnv = Object.keys(found.lane.env).length > 0;
    return { script: 'review-runner.sh', args: [instanceId], pidfileName: `review-runner-${instanceId.slice('reviewer-'.length)}.pid`, ...(hasEnv ? { env: found.lane.env } : {}) };
  }
  if (instanceId === 'ollama-proxy') {
    // The local Ollama pass-through proxy (src/ollama-proxy.js, started by scripts/ollama-proxy.sh, pid file ollama-proxy.pid). Restarts exactly as launch.sh starts it.
    return { script: 'ollama-proxy.sh', args: [instanceId], pidfileName: 'ollama-proxy.pid' };
  }
  return null; // no rule -- e.g. 'watchdog' (never restarts itself) or an unrecognized instanceId.
}

// The planned-restart marker for one lane: instances/<lane>.restart (written by scripts/restart-lane.sh, removed here when the restart is emitted).
function restartMarkerPath(instancesDir, instanceId) {
  return path.join(instancesDir, `${instanceId}.restart`);
}

function isProcessAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0); // signal 0: existence check only, doesn't actually signal the process.
    return true;
  } catch (e) {
    return false;
  }
}

function readCooldowns(cooldownPath) {
  try {
    return JSON.parse(fs.readFileSync(cooldownPath, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    if (e.name === 'SyntaxError') {
      console.error(`readCooldowns: failed to parse cooldown file ${cooldownPath} -- ${e.message}`);
      return {};
    }
    console.warn(`readCooldowns: failed to read cooldown file ${cooldownPath} -- ${e.code} -- ${e.message}`);
    return {};
  }
}

function writeCooldowns(cooldownPath, cooldowns) {
  fs.mkdirSync(path.dirname(cooldownPath), { recursive: true });
  fs.writeFileSync(cooldownPath, JSON.stringify(cooldowns));
}

// Does the daemon's pidfile name a live process that is this daemon? Covers a daemon that was just started and has not written its first heartbeat.
function pidfileHeld(pidDir, target) {
  let pid;
  try { pid = Number(fs.readFileSync(path.join(pidDir, target.pidfileName), 'utf8').trim()); } catch (e) { return false; }
  if (!(pid > 0) || !isProcessAlive(pid)) return false;
  try {
    const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0'); // a reused pid must not block the start forever
    return cmdline.some((a) => a.endsWith(target.script)) && cmdline.includes(target.args[0]);
  } catch (e) {
    return true; // cannot tell: never risk a second daemon
  }
}

// Lane hot-plug: the lanes and reviewer daemons that are defined but have no heartbeat file (`present` = the ids that have one, however old: stale
// ones belong to the restart rules). Records each start in `cooldowns`. Kill switch AGENT_MANAGER_LANE_HOTPLUG=off. Starts nothing while the pipeline is
// stopped (stop.sh's marker, next to the pids folder) or the lanes registry is malformed.
function startMissingActions({ present, cooldowns, now, dryRun, env = process.env, pidDir = null, desiredLanes, audit = () => {} }) {
  const actions = [];
  if (env.AGENT_MANAGER_LANE_HOTPLUG === 'off') return actions;
  if (pidDir && fs.existsSync(path.join(path.dirname(pidDir), 'pipeline-stopped'))) return actions;
  const coolingDown = (key) => cooldowns[key] && (now - cooldowns[key]) / 1000 < RESTART_COOLDOWN_SECONDS;
  const decide = (key, entry) => {
    if (dryRun) return;
    cooldowns[key] = now;
    audit(entry);
  };

  const problem = desiredLanes ? null : registryProblem(env);
  if (problem) {
    if (!coolingDown('_lanes-registry')) decide('_lanes-registry', { action: 'none', lane: null, reason: `lanes registry unreadable or malformed, nothing started: ${problem}` });
    return actions;
  }

  const desired = (desiredLanes || getLanes(env)).filter((l) => !l.oneShot);
  const plan = reconcileLanes({ desiredLanes: desired, liveSet: { liveLanes: present }, env });
  const wanted = new Set(plan.actions.filter((a) => a.type === 'start').map((a) => a.lane));
  // reconcileLanes names a reviewer only together with its lane's start; a live lane whose reviewer is missing needs it too.
  for (const lane of desired) {
    if (lane.enabled !== false && !lane.local && lane.reviewer) wanted.add(`reviewer-${lane.gpu}`);
  }

  for (const instanceId of wanted) {
    if (present.has(instanceId) || coolingDown(instanceId)) continue;
    const target = restartTargetFor(instanceId, env);
    if (!target) {
      decide(instanceId, { action: 'skip', lane: instanceId, reason: 'no restart target for this id' });
      continue;
    }
    if (pidDir && pidfileHeld(pidDir, target)) continue;
    const reason = 'no heartbeat';
    actions.push({
      instanceId,
      pid: null,
      action: 'start-missing',
      reason,
      script: target.script,
      args: target.args,
      pidfileName: target.pidfileName,
      ...(target.env ? { env: target.env } : {}),
    });
    decide(instanceId, { action: 'start-missing', lane: instanceId, reason });
  }
  return actions;
}

// Lane hot-plug, stop half (FF-1/1c): a worker or reviewer daemon that is no longer in lanes.json, or has enabled:false, is ended once its
// heartbeat says idle (or disabled). A busy lane is deferred to a later tick. The host lane is never stopped. Each decision writes a lane-reconcile
// audit line before anything is deleted. Kill switch AGENT_MANAGER_LANE_HOTPLUG=off. Returns the set of lane ids it stopped this tick.
const STOPPABLE_STATUSES = new Set(['idle', 'disabled']);

function pidfileForLane(laneId) {
  if (laneId === 'reviewer') return 'review-runner.pid';
  if (laneId.startsWith('reviewer-')) return `review-runner-${laneId.slice('reviewer-'.length)}.pid`;
  return `${laneId}.pid`;
}

function stopRemovedLanes({ instancesDir, heartbeats, pidDir, env = process.env, desiredLanes = null, dryRun = false, kill = process.kill, audit = () => {} }) {
  const stopped = new Set();
  if (dryRun || !pidDir || env.AGENT_MANAGER_LANE_HOTPLUG === 'off') return stopped;
  const problem = desiredLanes ? null : registryProblem(env);
  if (problem) return stopped; // fail closed: a malformed registry stops nothing
  const desired = desiredLanes || getLanes(env);

  const protectedIds = new Set(['reviewer']);
  if (env.AGENT_MANAGER_LOCAL_GPU) protectedIds.add(`worker-${env.AGENT_MANAGER_LOCAL_GPU}`);
  for (const lane of desired) if (lane.local === true) protectedIds.add(lane.id);

  const liveLanes = new Set([...heartbeats.keys()].filter((id) => id.startsWith('worker-') || id.startsWith('reviewer')));
  const plan = reconcileLanes({ desiredLanes: desired, liveSet: { liveLanes }, env });
  for (const action of plan.actions) {
    if (action.type !== 'stop') continue;
    const laneId = action.lane;
    if (protectedIds.has(laneId) || stopped.has(laneId)) continue;
    const hb = heartbeats.get(laneId);
    if (!hb) continue;
    if (!STOPPABLE_STATUSES.has(hb.status)) {
      audit({ action: 'deferred', lane: laneId, reason: `not idle (status ${hb.status ?? 'unknown'}), stop deferred to a later tick` });
      continue;
    }
    audit({ action: 'stop', lane: laneId, reason: `removed from lanes.json or disabled, status ${hb.status}` });
    const pidPath = path.join(pidDir, pidfileForLane(laneId));
    let pid = NaN;
    try { pid = Number(fs.readFileSync(pidPath, 'utf8').trim()); } catch (e) { /* no pidfile: nothing to signal */ }
    if (pid > 0) {
      try { kill(pid, 'SIGTERM'); } catch (e) { if (e.code !== 'ESRCH') console.warn(`[dead-process-check] SIGTERM to ${laneId} (pid ${pid}) failed: ${e.message}`); }
    }
    for (const file of [path.join(instancesDir, `${laneId}.json`), pidPath]) {
      try { fs.unlinkSync(file); } catch (e) { /* already gone */ }
    }
    stopped.add(laneId);
  }
  return stopped;
}

// dryRun (node src/dead-process-check.js --dry-run): the same actions are returned, but nothing is written or killed: no cooldown entry, no restart marker removed, no surviving draft child killed.
// Heartbeat carried on flag and restart actions (contract for the bash parser): the instance's lastHeartbeat, or '' when absent.
function heartbeatOf(hb) {
  return hb.lastHeartbeat != null ? String(hb.lastHeartbeat) : '';
}

async function deadProcessCheck({ instancesDir, cooldownPath, now = Date.now(), dryRun = false, killDraftChild = killSurvivingDraftChild, hotplug = null }) {
  const actions = [];
  let names = [];
  try {
    // Real heartbeat files are always named "<instanceId>.json" with no leading dot
    // (worker-1.json, reviewer.json, watchdog.json, ...). instances/ also holds non-
    // heartbeat state files that happen to end in .json -- .active-local-model.json (the
    // model-swap-thrashing guard's own state, agent-manager-common.sh's record_active_model)
    // and .watchdog-restart-cooldown.json (this module's own cooldown bookkeeping, written
    // a few lines below) -- both by convention dot-prefixed specifically so they're not
    // mistaken for a real instance here. Before this filter, .active-local-model.json was
    // getting read as a heartbeat: it has an `instanceId` field (whichever worker last
    // recorded model residency) but no `lastHeartbeat`/`pid`, so `new Date(undefined)` ->
    // NaN age and undefined pid -> isProcessAlive(undefined) -> false, which looked exactly
    // like "process confirmed gone" for a perfectly healthy worker -- confirmed live
    // 2026-08-19: repeated spurious "restarted worker-reasoning (was pid , ... heartbeat
    // stale NaNs)" restarts, every time that state file's instanceId matched a real,
    // already-alive worker, producing a duplicate process the startup liveness check then
    // had to reject (agent-manager-common.sh's check_instance_liveness) -- harmless once
    // rejected, but a needless spawn/reject cycle roughly every watchdog tick.
    names = fs.readdirSync(instancesDir).filter((f) => f.endsWith('.json') && !f.startsWith('.'));
  } catch (e) {
    console.warn(`[dead-process-check] readdirSync failed for ${instancesDir}: ${e.code ?? e.message}`);
    return actions;
  }

  const cooldowns = readCooldowns(cooldownPath);
  let cooldownsChanged = false;

  // AC-12: all heartbeat reads issue concurrently instead of serially (sweep wall-time
  // sum-of-latencies -> max-latency). Per-file failure isolation preserved: a bad/mid-
  // write file resolves to null here and is skipped below with the same warn it used to
  // get inline, rather than one slow/broken file blocking every read behind it.
  const heartbeats = await Promise.all(names.map((name) => fs.promises.readFile(path.join(instancesDir, name), 'utf8')
    .then((raw) => JSON.parse(raw))
    .catch((e) => {
      console.warn(`[dead-process-check] skipping unreadable heartbeat: ${name} -- ${e.message}`);
      return null;
    })));

  // Lane hot-plug, stop half (FF-1/1c): runs before the restart and stale rules, so a lane being stopped is not read as stale or restarted.
  let stoppedLanes = new Set();
  if (hotplug) {
    try {
      const byId = new Map();
      names.forEach((n, i) => { if (heartbeats[i]) byId.set(n.slice(0, -'.json'.length), heartbeats[i]); });
      stoppedLanes = stopRemovedLanes({ instancesDir, heartbeats: byId, pidDir: hotplug.pidDir, env: hotplug.env || process.env, desiredLanes: hotplug.desiredLanes, dryRun, kill: hotplug.kill, audit: hotplug.audit });
    } catch (e) {
      console.warn(`[dead-process-check] lane stop pass failed, restarts unaffected: ${e.message}`);
    }
    names.forEach((n, i) => { if (stoppedLanes.has(n.slice(0, -'.json'.length))) heartbeats[i] = null; });
  }

  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const hb = heartbeats[i];
    if (hb === null) continue; // already warned above.
    try {
      if (hb.instanceId === 'queue-watchdog') continue; // never watch ourselves.

      const ageSeconds = (now - new Date(hb.lastHeartbeat).getTime()) / 1000;
      // Planned restart (HUB1316, 2026-12-08): scripts/restart-lane.sh writes instances/<lane>.restart and then SIGTERMs the lane; the lane's trap writes
      // status 'restarting'. Such a worker is restarted as soon as its daemon is gone, without waiting STALE_HEARTBEAT_SECONDS (before this every planned
      // lane restart left the lane down 5 to 13 minutes). Still alive = still finishing its exit: wait. The cooldown below still applies.
      const markerPath = restartMarkerPath(instancesDir, hb.instanceId);
      // A review daemon that leaves because its scripts changed writes 'restarting' too (scripts/review-runner.sh leave_if_scripts_changed).
      const planned = /^(worker-|reviewer(-|$))/.test(hb.instanceId) && (hb.status === 'restarting' || fs.existsSync(markerPath));
      if (planned) {
        const plannedOwnerPid = hb.daemonPid != null ? hb.daemonPid : hb.pid;
        if (isProcessAlive(plannedOwnerPid)) continue;
        const lastPlanned = cooldowns[hb.instanceId];
        if (lastPlanned && (now - lastPlanned) / 1000 < RESTART_COOLDOWN_SECONDS) continue;
        const plannedTarget = restartTargetFor(hb.instanceId);
        if (!plannedTarget) continue; // not a lane any more: the normal stale path flags it later.
        actions.push({
          instanceId: hb.instanceId,
          pid: hb.pid,
          heartbeat: heartbeatOf(hb),
          action: 'restart',
          reason: `planned restart (restart marker or 'restarting' heartbeat), process gone, heartbeat ${Math.round(ageSeconds)}s old`,
          script: plannedTarget.script,
          args: plannedTarget.args,
          pidfileName: plannedTarget.pidfileName,
          ...(plannedTarget.env ? { env: plannedTarget.env } : {}),
        });
        if (!dryRun) { try { fs.unlinkSync(markerPath); } catch (e) { /* already gone */ } }
        cooldowns[hb.instanceId] = now;
        cooldownsChanged = true;
        continue;
      }
      if (ageSeconds < STALE_HEARTBEAT_SECONDS) continue; // recently updated, fine.

      // Liveness must be judged against daemonPid, not plain pid (2026-09-15,
      // root-caused live from a real duplicate worker-1: pids 205693 and 1198141 both
      // running simultaneously). heartbeat.js's writeHeartbeatFile -- called from INSIDE
      // local-draft.js during plan/implement passes -- intentionally overwrites `pid`
      // with the in-flight child's OWN pid for most of a real call's lifetime (see this
      // file's own findOrphanedModelCallProcesses comment, and heartbeat.js's header).
      // If that child exits (call finishes, crashes, gets OOM-killed) before the daemon's
      // bash loop gets back around to writing a fresh heartbeat with its own pid, a
      // heartbeat that goes stale in that exact window still shows `pid` pointing at a
      // now-dead child -- `isProcessAlive(hb.pid)` reports false even though the real
      // daemon (bash loop, `daemonPid`) is very much alive, so this fired a plain
      // 'restart' action with no recheck, and queue-watcher.sh's restart path spawns
      // unconditionally, producing a second live daemon under the same instanceId. The
      // exact same bug class was already fixed on 2026-09-07 for the bash-side startup
      // gate (agent-manager-common.sh's check_instance_liveness, which falls back to
      // daemonPid) but never ported to this decision path. `hb.pid` is still the right
      // target to SIGKILL for a genuine zombie below (it's the actual stuck call), only
      // the overall alive/dead verdict needs the stable daemon identity.
      const ownerPid = hb.daemonPid != null ? hb.daemonPid : hb.pid;
      const pidAlive = isProcessAlive(ownerPid);
      const isWorker = hb.instanceId.startsWith('worker-');
      const zombieThreshold = isSlowLane(hb.instanceId) ? WORKER_ZOMBIE_THRESHOLD_SECONDS_SLOW : WORKER_ZOMBIE_THRESHOLD_SECONDS;
      const isZombie = pidAlive && isWorker && ageSeconds >= zombieThreshold;

      if (pidAlive && !isZombie) continue; // still alive, just a slow single call (or a non-worker instance, which keeps the strict PID-gate).

      const lastRestart = cooldowns[hb.instanceId];
      if (lastRestart && (now - lastRestart) / 1000 < RESTART_COOLDOWN_SECONDS) continue; // a just-launched replacement may not have its first heartbeat yet.

      const target = restartTargetFor(hb.instanceId);
      if (!target) {
        actions.push({ instanceId: hb.instanceId, pid: hb.pid, heartbeat: heartbeatOf(hb), action: 'flag', reason: `stale ${Math.round(ageSeconds)}s, pid ${pidAlive ? 'alive' : 'gone'}, no restart rule matches` });
        continue;
      }

      if (!isZombie && !dryRun) killDraftChild({ heartbeatPid: hb.pid }); // daemon confirmed dead: kill its surviving draft child before relaunch.
      actions.push({
        instanceId: hb.instanceId,
        pid: hb.pid,
        heartbeat: heartbeatOf(hb),
        action: isZombie ? 'restart-after-kill' : 'restart',
        reason: (hb.instanceId === 'ollama-proxy' ? 'ollama-proxy down: ' : '') + (isZombie ? `zombie: pid lingered but heartbeat stale ${Math.round(ageSeconds)}s` : `process confirmed gone, heartbeat stale ${Math.round(ageSeconds)}s`),
        script: target.script,
        args: target.args,
        pidfileName: target.pidfileName,
        ...(target.env ? { env: target.env } : {}),
      });
      cooldowns[hb.instanceId] = now;
      cooldownsChanged = true;
    } catch (e) {
      console.warn(`[dead-process-check] skipping heartbeat ${name} after a processing error: ${e.message}`);
      // Also surface the failure in the returned report, not only stderr: the bash side reads these actions. The worker is listed by id with the error
      // (log only, nothing is restarted for it); the remaining heartbeats are still checked.
      actions.push({
        instanceId: (hb && hb.instanceId) || name,
        pid: hb && hb.pid != null ? hb.pid : null,
        heartbeat: hb ? heartbeatOf(hb) : '',
        action: 'flag',
        reason: `restart check failed: ${e.message}`,
      });
      // Malformed heartbeat contents (e.g. an unparseable lastHeartbeat) hit here --
      // read/parse failures are already caught above and skipped before this loop, same
      // "don't let one bad file stop the rest" treatment either way.
    }
  }

  // Only reached when instances/ could be listed (the early return above): with the live set unknown nothing is started.
  if (hotplug) {
    const before = JSON.stringify(cooldowns);
    try {
      const present = new Set(names.filter((n) => !stoppedLanes.has(n.slice(0, -'.json'.length))).map((n) => n.slice(0, -'.json'.length)));
      actions.push(...startMissingActions({ ...hotplug, present, cooldowns, now, dryRun }));
    } catch (e) {
      console.warn(`[dead-process-check] lane reconcile failed, restarts unaffected: ${e.message}`);
    }
    if (JSON.stringify(cooldowns) !== before) cooldownsChanged = true;
  }

  if (cooldownsChanged && !dryRun) writeCooldowns(cooldownPath, cooldowns);
  return actions;
}

// Orphaned model-call child process detection (2026-08-24, pipeline hardening --
// Grimmethy: "that going looking needs to be an automated process"). Caught live: killing
// a worker daemon's own bash loop (e.g. to pick up a code fix) does NOT kill its
// in-flight `node local-draft.js` child -- that process just keeps running, one seen
// stuck 11+ minutes, still holding the GPU single-flight lock, silently blocking every
// NEW draft call pipeline-wide with no error anywhere. dead-process-check.js above
// already handles "this daemon INSTANCE looks dead, restart it" via heartbeat staleness;
// this is the complementary case its own heartbeat mechanism can't see at all -- the
// PARENT is confirmed gone, but a CHILD it spawned is still alive and unaccounted for.
//
// Detection is the standard, portable Unix orphan signal: when a parent process dies,
// its children are re-parented to PID 1 (the init/reaper process) rather than being
// killed automatically. A `node local-draft.js` process with ppid===1 is therefore, by
// construction, no longer under ANY daemon's control -- there is no legitimate
// "in-flight call the current worker is waiting on" story for it, since a live worker's
// real in-flight call always has that worker's own bash PID as its parent. No heartbeat
// cross-referencing needed (and none attempted) -- ppid===1 alone is sufficient and
// avoids the fragile alternative of trying to match a specific expected PPID across
// bash's own subshell/command-substitution process nesting.
//
// Killing an orphan is unambiguously safe: by definition nothing is waiting on its
// result (its own parent, the only thing that could have been, is gone), and the task
// file it was working from is untouched on disk, so a fresh worker claim just starts a
// real new attempt -- same "always reversible, never lose real queued work" property
// dead-process-check.js's own daemon restarts already have.
const DRAFT_RUNNER_SCRIPT = 'local-draft.js';
// Node options that take their value as the NEXT argument (the --opt=value form needs no entry).
const NODE_OPTS_WITH_VALUE = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions', '--env-file', '--title', '--input-type', '--stack-size']);
// Node options that make node run something other than a script file: a local-draft.js
// mention after one of these is not the draft runner (e.g. `node --test src/local-draft.js`).
const NODE_OPTS_NOT_A_SCRIPT = new Set(['-e', '--eval', '-p', '--print', '--test', '-i', '--interactive']);

function baseName(s) { return String(s).split('/').pop(); }

// Decides from the argument list alone (2026-12-25 merge-run incident: a merge whose --reason
// text named local-draft.js was SIGKILLed because a whole-command-line regex matched it).
// True only when the program is node and its first non-option argument is a path whose file
// name is exactly local-draft.js. Node options before the script are skipped.
function isDraftRunnerArgv(argv) {
  if (!Array.isArray(argv) || argv.length < 2) return false;
  if (baseName(argv[0]) !== 'node') return false;
  for (let i = 1; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (NODE_OPTS_NOT_A_SCRIPT.has(arg)) return false;
    if (arg.startsWith('-')) {
      if (NODE_OPTS_WITH_VALUE.has(arg)) i += 1;
      continue;
    }
    return baseName(arg) === DRAFT_RUNNER_SCRIPT;
  }
  return false;
}

// Reads /proc/<pid>/cmdline split at NUL. Null when unreadable or empty: such a process is never killed.
function readProcArgv(pid, readFile = (p) => fs.readFileSync(p, 'utf8')) {
  let raw;
  try { raw = readFile(`/proc/${pid}/cmdline`); } catch (e) { return null; }
  const parts = String(raw).split('\0');
  if (parts.length && parts[parts.length - 1] === '') parts.pop();
  return parts.length && parts[0] !== '' ? parts : null;
}

// One line per kill, written before the signal (P-4): pid, parent, reason and argv cut to 160 characters.
function killLogLine({ pid, ppid, argv, reason }) {
  const shown = (Array.isArray(argv) ? argv.join(' ') : '').slice(0, 160);
  return `[dead-process-check] kill pid=${pid} ppid=${ppid} reason=${reason} argv=${shown}`;
}

function defaultKillLog(line) {
  try { console.error(line); return true; } catch (e) { return false; }
}

function listProcessesWithPpid() {
  const { execFileSync } = require('child_process');
  const out = execFileSync('ps', ['-eo', 'pid,ppid,cmd', '--no-headers'], { encoding: 'utf8' });
  return out.split('\n').map((line) => {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    return m ? { pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3] } : null;
  }).filter(Boolean);
}

// 2026-08-26 (Grimmethy: "Please look at the watchdogs restart mechanism" -- an 8.5-hour
// stuck-lock incident this investigates). CORRECTED assumption: this used to filter on
// `p.ppid === 1`, on the theory that a dead parent's child always reparents to true init.
// Confirmed live this box does NOT reparent orphans to PID 1 -- it runs under a
// `systemd --user` session, which (like most modern desktop/session-managed Linux setups)
// acts as its own subreaper, so an orphan lands on that session's own scope/manager
// process instead. That process is itself NOT permanent (confirmed live: the one from
// this exact incident, PPID 902699, was ALSO gone by the time this was diagnosed), so
// hardcoding any single "the real reaper is PID X" assumption would just move the same
// bug rather than fix it. This never fired ONCE across an entire 8.5-hour incident that
// it exists specifically to catch (44 accumulated zombie local-worker.sh loops, each with
// its own stuck local-draft.js child, none ever reparented to 1) -- confirmed live via
// `ps -ejH` during the incident: every stuck child's ppid was 902699, never 1.
//
// Robust fix: don't guess the reaper's identity at all. A `local-draft.js` process is
// legitimate exactly when SOME currently-alive worker daemon's own heartbeat file
// records it as that worker's real child (heartbeat.pid === the child's ppid, since a
// worker's own bash `$$` never changes across its lifetime, including while its child is
// running). Anything else -- ppid 1, ppid some other now-dead reaper, ppid a completely
// unrelated live process -- has, by construction, no live worker that considers it "my
// current in-flight call," which is the actual property this function has always cared
// about (see this section's own header comment above).
function currentWorkerHeartbeatPids(instancesDir) {
  const pids = new Set();
  let names;
  try {
    names = fs.readdirSync(instancesDir).filter((f) => f.endsWith('.json') && !f.startsWith('.'));
  } catch (e) {
    return null; // instances/ unreadable -- liveness is unknown, so the caller must flag nothing (fail safe).
  }
  for (const name of names) {
    try {
      const hb = JSON.parse(fs.readFileSync(path.join(instancesDir, name), 'utf8'));
      if (hb.instanceId && hb.instanceId.startsWith('worker-') && hb.pid) pids.add(hb.pid);
    } catch (e) {
      // Unparsable/unreadable heartbeat -- its pid is unknown, so a live worker's child could
      // look like an orphan. Liveness is unknown: the caller must flag nothing (fail safe).
      return null;
    }
  }
  return pids;
}

// 2026-08-26, same day as the fix above: that fix was ITSELF broken. `p.ppid` is the
// immediate parent only, but a worker script invokes local-draft.js as
// `draft_result="$(node local-draft.js ...)"` -- bash `$(...)` command substitution always
// forks an intermediate subshell to run the command, so the node process's REAL kernel
// ppid is that ephemeral subshell's own pid, never the worker script's own `$$` (which is
// what gets written into the heartbeat file and never changes across the worker's life).
// Confirmed live: every currently-running local-draft.js process's ppid failed to match
// its own worker's heartbeat pid, 100% of the time -- meaning `!liveWorkerPids.has(p.ppid)`
// was true for every single legitimate in-flight call, not just real orphans. Any watchdog
// tick landing while a call was still running would kill it mid-flight, which is what
// actually produced the "draft call failed" / empty-output pattern this was investigating.
// Fix: walk the full ancestor chain (following ppid repeatedly through as many intermediate
// subshells as bash happens to have forked) instead of only checking the immediate parent.
// A process is a legitimate in-flight call if ANY ancestor is a live worker's heartbeat
// pid; it's a genuine orphan only if the chain runs out (hits an unknown/missing pid)
// without ever matching one. Capped at a generous depth so a `ps` result with a pid/ppid
// cycle or a bug elsewhere can't spin this forever.
const MAX_ANCESTOR_DEPTH = 25;

// Kill the surviving local-draft.js child of a worker whose daemon is confirmed dead.
// Once the daemon is gone its child is reparented, so a ppid walk starting from the daemon
// pid finds nothing. The link that survives is the heartbeat pid, because local-draft.js
// overwrites `pid` with its own pid during a call. Walk downward from that pid, SIGTERM any
// local-draft.js process found, wait one bounded interval, then SIGKILL survivors.
// Only the restart (non-zombie) path calls this, so the owning daemon is already gone.
function killSurvivingDraftChild({ heartbeatPid, listProcesses = listProcessesWithPpid, sleepMs = 500, readArgv = readProcArgv, kill = (pid, sig) => process.kill(pid, sig), isAlive = isProcessAlive, log = defaultKillLog }) {
  const killed = [];
  if (!heartbeatPid) return killed;
  let processes;
  try { processes = listProcesses(); } catch (e) { return killed; }
  const byPid = new Map(processes.map((p) => [p.pid, p]));
  const childrenOf = new Map();
  for (const p of processes) {
    if (!childrenOf.has(p.ppid)) childrenOf.set(p.ppid, []);
    childrenOf.get(p.ppid).push(p.pid);
  }
  const candidates = [];
  const seen = new Set();
  const queue = [heartbeatPid];
  while (queue.length > 0) {
    const pid = queue.shift();
    if (seen.has(pid)) continue;
    seen.add(pid);
    const proc = byPid.get(pid);
    if (proc && proc.cmd.includes(DRAFT_RUNNER_SCRIPT)) { const argv = readArgv(pid); if (isDraftRunnerArgv(argv)) candidates.push({ pid, ppid: proc.ppid, argv }); }
    for (const child of childrenOf.get(pid) || []) queue.push(child);
  }
  const info = new Map(candidates.map((c) => [c.pid, c]));
  for (const c of candidates) {
    const line = killLogLine({ pid: c.pid, ppid: c.ppid, argv: c.argv, reason: `surviving draft child of dead worker heartbeat pid ${heartbeatPid}` });
    if (!log(line)) continue; // no log line, no kill (P-4)
    try { kill(c.pid, 'SIGTERM'); killed.push(c.pid); } catch (e) { /* already gone */ }
  }
  if (killed.length === 0) return killed;
  const sab = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(sab, 0, 0, sleepMs);
  for (const pid of killed) {
    const c = info.get(pid);
    if (isAlive(pid) && log(killLogLine({ pid, ppid: c.ppid, argv: c.argv, reason: 'SIGTERM ignored, escalating to SIGKILL' }))) { try { kill(pid, 'SIGKILL'); } catch (e) { /* already gone */ } }
  }
  return killed;
}

function hasLiveWorkerAncestor(pid, pidToPpid, liveWorkerPids) {
  let current = pid;
  for (let i = 0; i < MAX_ANCESTOR_DEPTH; i += 1) {
    if (liveWorkerPids.has(current)) return true;
    const parent = pidToPpid.get(current);
    if (!parent || parent === current) return false; // chain ends (pid 1, unknown, or self-loop)
    current = parent;
  }
  return false;
}

// 2026-08-26, third pass at this same function, same day: the ancestor-walk fix above was
// STILL wrong, for a different reason. `instances/<id>.json`'s `pid` field is not the
// stable value that fix (and the one before it) assumed -- src/heartbeat.js's
// writeHeartbeatFile, called from INSIDE local-draft.js during its own plan/implement
// passes (added 2026-08-22/25 for queued-vs-working status, see that file's own header),
// intentionally overwrites it with `process.pid`, i.e. the in-flight local-draft.js
// child's OWN pid -- not the daemon's. So for most of a real call's lifetime, the
// "live worker pid" IS the exact pid of the process being checked, not an ancestor of it.
// An ancestor-only walk can never match that (it only ever looks upward, never at the
// node itself), so it kept killing real in-flight calls exactly as before. Confirmed
// live: instances/worker-reasoning.json's recorded pid was identical to the running
// local-draft.js process's own pid, sampled 3x while draft/implement was actively
// running. Fix: legitimate if EITHER the process's own pid is a live worker heartbeat
// pid (the common case once local-draft.js's own heartbeat write has fired) OR any
// ancestor is (the brief window between bash's pre-spawn heartbeat write, using the
// daemon's real pid, and local-draft.js's first internal heartbeat write).
// A model-call process started by src/dry-run.js (the task-atomization replay lab) has no worker ancestor on purpose: it is a supported replay, not an
// orphan, and the watchdog SIGKILLed the first one ~95 s in. dry-run.js sets AGENT_MANAGER_DRY_RUN=1 in the child's environment; that is the marker.
function isDryRunProcess(pid, readEnviron = (p) => fs.readFileSync(`/proc/${p}/environ`, 'utf8')) {
  try { return readEnviron(pid).split('\0').includes('AGENT_MANAGER_DRY_RUN=1'); } catch (_) { return false; }
}

function findOrphanedModelCallProcesses({ listProcesses = listProcessesWithPpid, instancesDir, readEnviron, readArgv = readProcArgv } = {}) {
  let processes;
  try {
    processes = listProcesses();
  } catch (e) {
    console.error(`[dead-process-check] ps failed; skipping orphan sweep this pass -- ${e.message}`);
    return []; // `ps` unavailable/failed -- never guess a kill on uncertainty.
  }
  const liveWorkerPids = currentWorkerHeartbeatPids(instancesDir);
  if (liveWorkerPids === null) {
    // Heartbeat state could not be fully read. Absence of evidence is not evidence of death:
    // never report a process as an orphan on uncertainty. Worst case is a missed orphan, retried next sweep.
    console.error('[dead-process-check] heartbeat state unreadable; skipping orphan sweep this pass');
    return [];
  }
  const pidToPpid = new Map(processes.map((p) => [p.pid, p.ppid]));
  const orphans = [];
  for (const p of processes) {
    if (!p.cmd || !p.cmd.includes(DRAFT_RUNNER_SCRIPT)) continue;
    if (liveWorkerPids.has(p.pid) || hasLiveWorkerAncestor(p.ppid, pidToPpid, liveWorkerPids)) continue;
    const argv = readArgv(p.pid);
    if (!isDraftRunnerArgv(argv) || isDryRunProcess(p.pid, readEnviron)) continue;
    orphans.push({ ...p, argv });
  }
  return orphans;
}

async function main() {
  const { pipelineDir } = getConfig();
  const instancesDir = sharedInstancesDir(pipelineDir);
  const cooldownPath = path.join(instancesDir, '.watchdog-restart-cooldown.json');

  // AC-13: deadProcessCheck is now async (AC-12) -- awaited here so `actions` is the
  // resolved array, not a Promise (a bare Promise is not iterable, which would have
  // thrown on the very next line).
  const dryRun = process.argv.slice(2).includes('--dry-run'); // a diagnostic run by hand prints the actions and changes nothing
  const hotplug = {
    pidDir: path.join(os.homedir(), '.local', 'state', 'agent-manager', 'pids'), // launch.sh's PID_DIR
    audit: (entry) => {
      if (!logPipelineEvent(pipelineDir, 'lane-reconcile', entry)) console.error(`[dead-process-check] could not write lane-reconcile audit line: ${JSON.stringify(entry)}`);
    },
  };
  const actions = await deadProcessCheck({ instancesDir, cooldownPath, dryRun, hotplug });
  for (const action of actions) process.stdout.write(`${JSON.stringify(action)}\n`);

  // A kill line is written before each stdout kill-orphan action; a failed log write means no kill (P-4).
  const orphans = findOrphanedModelCallProcesses({ instancesDir }).filter((orphan) => defaultKillLog(killLogLine({ pid: orphan.pid, ppid: orphan.ppid, argv: orphan.argv, reason: 'orphaned model-call process, no live worker in its ancestor chain' })));
  for (const orphan of orphans) {
    process.stdout.write(`${JSON.stringify({ action: 'kill-orphan', pid: orphan.pid, reason: `orphaned model-call process (no live worker in its ancestor chain, ppid=${orphan.ppid}, cmd: ${orphan.cmd.slice(0, 120)})` })}\n`);
  }
}

module.exports = {
  deadProcessCheck, restartTargetFor, restartMarkerPath, isProcessAlive, findOrphanedModelCallProcesses, isDryRunProcess, killSurvivingDraftChild, isDraftRunnerArgv, readProcArgv, killLogLine,
  // Exported for pipeline-health-audit.js's checkDaemonCounts, which needs the exact same
  // "walk the ancestor chain through bash's own subshell forks" logic -- see this
  // function's own header for the full incident history. Generic in its target set (any
  // Set of pids), despite the worker-specific name kept as-is to avoid drifting from its
  // original, already-battle-tested implementation.
  hasLiveWorkerAncestor, MAX_ANCESTOR_DEPTH,
};

if (require.main === module) {
  // main() is async (AC-13) -- catch here so a rejected promise surfaces on stderr with a
  // non-zero exit instead of becoming an unhandled rejection warning.
  main().catch((e) => { console.error('[dead-process-check]', (e && e.stack) || e); process.exit(1); });
}
