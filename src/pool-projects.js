'use strict';

// pool-projects.js -- which suite projects an idle lane may borrow work from (docs/design-notes/idle-pool-borrowing.md).
//
// A registered project (projects.json) opts in with `"pool": true`. This module answers "given the ACTIVE project, which pool projects are
// there, in what order, and what env makes one invocation run in that project's context". The loops that use it (worker lanes, reviewer, apply
// loop, watchdog) are separate changes; this only computes the list and the env.
//
// * Deduplicated by the real path of pipelineDir: projects.json has duplicate registrations of one project under two mount paths.
// * A project is skipped when its repo or its queue/ dir does not exist, and the ACTIVE project is never in the pool.
// * Ordered least-recently-borrowed first (never-borrowed first, in projects.json order), so every suite project gets GPU time instead of the
//   first entry with work hogging it. State: ~/.local/state/agent-manager/pool-state.json (AGENT_MANAGER_POOL_STATE_PATH overrides).
// * AGENT_MANAGER_POOL_BORROW=false switches the whole thing off.
//
// Premium reach (2026-10-18, Grimmethy: "premium priority tasks happen regardless of what project repo is currently selected (currently
// selected repo still wins the tie)"): registeredProjects() is the same list WITHOUT the `pool` opt-in -- every registered project -- and
// premiumProjects() keeps the ones holding a premiumPriority task in the queue stage a role works on (hasPremium; it only picks WHICH
// project a borrowed tick visits -- the lane-aware ranking stays in next-claimable-task.js). Its order/backoff state is separate
// ('premium-<role>' keys) from idle borrowing's. Every premium borrow is written to the HOME project's pipeline history ('premium-borrow').
// AGENT_MANAGER_PREMIUM_REACH=false switches it off, independently of AGENT_MANAGER_POOL_BORROW.
//
// The env for a borrowed invocation sets the project's paths but PINS AGENT_MANAGER_INSTANCES_DIR to the lane's home instances dir
// (src/instances-dir.js), so heartbeats and GPU locks stay shared. Keys a project does not define (APPLY_REPO_ROOT, GREP_DIRS) are UNSET, the
// same rule the dashboard applies when it switches project, so the previous project's value can never leak into a borrowed one.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { openQueueCache, readTaskCached } = require('./queue-cache.js');   // node built-ins only: safe to load from the bash-called CLI too
const { unmetPrerequisiteHubs } = require('./hub-prerequisites.js');   // fs + path only: safe to load from the bash-called CLI
const { dependencyReleased } = require('./dependency-release.js');   // built-ins and leaf modules only: safe to load from the bash-called CLI

const PROJECTS_PATH = process.env.AGENT_MANAGER_PROJECTS_PATH || path.join(__dirname, '..', 'projects.json');

function enabled() {
  return String(process.env.AGENT_MANAGER_POOL_BORROW || '').trim().toLowerCase() !== 'false';
}

function statePath() {
  return process.env.AGENT_MANAGER_POOL_STATE_PATH || path.join(os.homedir(), '.local', 'state', 'agent-manager', 'pool-state.json');
}

// Borrowing is tracked per ROLE (worker / reviewer): a worker that found a project's draft queue empty must not hide a project that has
// reviews waiting from the reviewer. The worker's keys are the plain realpath (unchanged); other roles are prefixed.
function roleKey(role, pipe) { return role && role !== 'worker' ? `${role}|${pipe}` : pipe; }

function real(p) {
  if (!p) return '';
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

function readProjects(projectsPath = PROJECTS_PATH) {
  try {
    const list = JSON.parse(fs.readFileSync(projectsPath, 'utf8'));
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}

function readState(file = statePath()) {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!s || typeof s !== 'object') return { lastBorrowedAt: {}, emptyUntil: {}, emptySig: {}, emptyAt: {} };
    const obj = (v) => (v && typeof v === 'object' ? v : {});
    return { ...s, lastBorrowedAt: obj(s.lastBorrowedAt), emptyUntil: obj(s.emptyUntil), emptySig: obj(s.emptySig), emptyAt: obj(s.emptyAt) };
  } catch { return { lastBorrowedAt: {}, emptyUntil: {}, emptySig: {}, emptyAt: {} }; }
}

// Records that a lane just borrowed from this project (drives the least-recently-borrowed ordering). Best-effort.
function markBorrowed(pipelineDir, { now = new Date(), file = statePath(), role = 'worker' } = {}) {
  try {
    const state = readState(file);
    const key = roleKey(role, real(pipelineDir));
    state.lastBorrowedAt[key] = now.toISOString();
    // A borrow that found WORK in a project whose queue signature had not changed since it was marked empty means the signature skip would have missed it
    // (time-based eligibility, or a producer that did not touch a queue dir): count it, it is the health metric of the skip (ADR-0024 rule 6).
    if (state.emptySig[key] && state.emptySig[key] === queueSignature(pipelineDir)) state.reconcileCorrections = (state.reconcileCorrections || 0) + 1;
    delete state.emptyUntil[key];
    delete state.emptySig[key];
    delete state.emptyAt[key];
    writeState(file, state);
  } catch { /* ordering is a nicety; never break a lane over it */ }
}

// A project a lane just visited and found nothing to do in is skipped for a while (default 5 min, AGENT_MANAGER_POOL_EMPTY_BACKOFF_SECS) so an
// idle lane does not re-run a whole tick against every empty suite project every cycle. A borrow that DID work clears it.
function emptyBackoffMs() {
  const n = Number(process.env.AGENT_MANAGER_POOL_EMPTY_BACKOFF_SECS);
  return Number.isFinite(n) && n >= 0 ? n * 1000 : 5 * 60 * 1000;
}

// ADR-0024: once a project has been found empty it stays skipped while its queue has not CHANGED, not just for a flat 5 minutes. The signature is the
// name + mtime of every direct sub-directory of <pipelineDir>/queue (a task file added, removed or renamed changes its directory's mtime; one stat each).
// Over-sensitivity is the safe direction (a changed signature just means the old behaviour, a visit), so no directory is excluded. A counted reconcile
// (AGENT_MANAGER_POOL_EMPTY_RECONCILE_SECS, default 1800, 0 turns the signature skip off) revisits a quiet project anyway to catch time-based eligibility.
function reconcileMs() {
  const n = Number(process.env.AGENT_MANAGER_POOL_EMPTY_RECONCILE_SECS);
  return Number.isFinite(n) && n >= 0 ? n * 1000 : 30 * 60 * 1000;
}

function queueSignature(pipelineDir) {
  try {
    const qdir = path.join(pipelineDir, 'queue');
    const parts = [];
    for (const name of fs.readdirSync(qdir).sort()) {
      try {
        const st = fs.statSync(path.join(qdir, name));
        if (st.isDirectory()) parts.push(`${name}:${Math.round(st.mtimeMs)}`);
      } catch { /* vanished between readdir and stat: the next signature differs anyway */ }
    }
    return parts.join('|');
  } catch { return ''; }
}

// Premium reach keeps the plain timer: a premium task can become claimable through ANOTHER project's queue (hub dependencies), which this signature cannot see.
const usesSignature = (role) => !String(role || '').startsWith('premium');

function markEmpty(pipelineDir, { now = new Date(), file = statePath(), ttlMs = emptyBackoffMs(), role = 'worker' } = {}) {
  try {
    const state = readState(file);
    const key = roleKey(role, real(pipelineDir));
    state.emptyUntil[key] = new Date(now.getTime() + ttlMs).toISOString();
    if (usesSignature(role) && reconcileMs() > 0) {
      state.emptySig[key] = queueSignature(pipelineDir);
      state.emptyAt[key] = now.toISOString();
    }
    writeState(file, state);
  } catch { /* best-effort */ }
}

function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

// The per-entry rules every list shares: an entry needs repoRoot + pipelineDir, is deduped by realpath(pipelineDir), is never the ACTIVE
// project (`active` = { repoRoot, pipelineDir } of the project the pipeline is running now, default the process env), and is skipped when its
// repo or queue/ dir is missing. `requirePool` keeps only `pool: true` entries (idle borrowing); premium reach passes false. Entries keep
// their projects.json `index` and realpath `pipe` for ordering; stripProject() drops them.
function eligibleEntries({ projectsPath = PROJECTS_PATH, active, requirePool = true } = {}) {
  const act = active || { repoRoot: process.env.AGENT_MANAGER_REPO_ROOT, pipelineDir: process.env.AGENT_MANAGER_PIPELINE_DIR };
  const activePipe = real(act.pipelineDir || act.repoRoot);
  const activeRepo = real(act.repoRoot);
  const seen = new Set();
  const out = [];
  readProjects(projectsPath).forEach((e, index) => {
    if (!e || (requirePool && e.pool !== true) || !e.repoRoot || !e.pipelineDir) return;
    const pipe = real(e.pipelineDir);
    if (seen.has(pipe)) return;
    seen.add(pipe);
    if (pipe === activePipe || real(e.repoRoot) === activeRepo) return;
    if (!fs.existsSync(e.repoRoot) || !fs.existsSync(path.join(e.pipelineDir, 'queue'))) return;
    out.push({
      index, pipe,
      label: e.label || path.basename(e.repoRoot),
      repoRoot: e.repoRoot,
      pipelineDir: e.pipelineDir,
      domainsPath: e.domainsPath || path.join(e.pipelineDir, 'task-domains.json'),
      applyRepoRoot: e.applyRepoRoot || null,
      grepDirs: e.grepDirs || null,
    });
  });
  return out;
}

const stripProject = ({ index, pipe, ...p }) => p;

// Least-recently-borrowed first under state key `key`, projects.json order as the tiebreak.
function orderByLastBorrowed(entries, state, key) {
  const last = (p) => Date.parse(state.lastBorrowedAt[roleKey(key, p.pipe)]) || 0;
  return [...entries].sort((a, b) => last(a) - last(b) || a.index - b.index).map(stripProject);
}

const backedOff = (state, key, pipe, now) => {
  const k = roleKey(key, pipe);
  if (Date.parse(state.emptyUntil[k]) > now.getTime()) return true;               // the flat timer, as before
  const sig = state.emptySig && state.emptySig[k];
  if (!sig || !usesSignature(key)) return false;
  const at = Date.parse(state.emptyAt[k]);
  if (!Number.isFinite(at) || now.getTime() - at >= reconcileMs()) return false;   // reconcile: visit it again
  return queueSignature(pipe) === sig;                                             // unchanged since it was found empty: still empty
};

// -> [{ label, repoRoot, pipelineDir, domainsPath, applyRepoRoot, grepDirs }] in borrow order (pool:true projects only).
function poolProjects({ projectsPath = PROJECTS_PATH, active, stateFile = statePath(), now = new Date(), includeBackedOff = false, role = 'worker' } = {}) {
  if (!enabled()) return [];
  const state = readState(stateFile);
  const out = eligibleEntries({ projectsPath, active, requirePool: true })
    .filter((p) => includeBackedOff || !backedOff(state, role, p.pipe, now));
  return orderByLastBorrowed(out, state, role);
}

// Every registered project (pooled or not), same shape and rules as poolProjects(), in projects.json order.
function registeredProjects({ projectsPath = PROJECTS_PATH, active } = {}) {
  return eligibleEntries({ projectsPath, active, requirePool: false }).map(stripProject);
}

function premiumReachEnabled() {
  return String(process.env.AGENT_MANAGER_PREMIUM_REACH || '').trim().toLowerCase() !== 'false';
}

const LANE_RE = /^[A-Za-z0-9_.-]+$/;   // a lane is an instance id (worker-3090); anything else is ignored rather than joined into a path

// The queue stages a role takes work from: a worker claims from pending/ and resumes its own drafting/<lane>/, and the tick's own seeding
// generates a premium adhoc/ or derived/ task first, ahead of every source and the generation throttle (lib/task-selection.js
// premiumPreemptedTask); the reviewer reads review/; the apply loop reads approved/. 'worker-seed' is just the generation stages, which a
// premium-only borrowed tick checks before running the seeding step (so it never generates regular work in another project).
function premiumStageDirs(role, lane) {
  if (role === 'worker') return ['adhoc', 'derived', 'pending', ...(lane && LANE_RE.test(lane) ? [path.join('drafting', lane)] : [])];
  if (role === 'worker-seed') return ['adhoc', 'derived'];
  if (role === 'reviewer') return ['review'];
  if (role === 'apply') return ['approved'];
  return [];
}

// A premium task only wins the tie for its project (hasPremium) when a lane could actually claim it. 2026-10-25: six premium stacked hub children in the
// home queue's adhoc/ were each held by an unmet dependsOn (their dependency sat in needs-clarification, blocked, coordinating or adhoc for 66-69 h), yet
// hasPremium counted them, so every lane answered "home has premium work", never borrowed another repo's premium task, and last did so on 2026-10-22.
// These helpers mirror the gates nextAdhocLikeTask (task-sources.js) applies to adhoc/ and derived/ candidates, WITHOUT loading config, the source
// registry (hasPremium is called from bash on every tick). dependsOn is answered by the lanes' own rule (dependency-release.js, read-only; git is
// asked only for a done record nothing else releases). Deliberate gaps, both the old behaviour: not hubOrder.siblingHolds or the derived hold (a
// premium task held only by those still counts, as before).
const GATED_PREMIUM_STAGES = new Set(['adhoc', 'derived']);   // the only stages whose claim path gates on dependsOn/softDependsOn/prerequisiteHubs

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

const DONE_DIRS = [['done'], ['done', '_archived_no_action']];
function doneRecord(pipelineDir, depId) {
  for (const parts of DONE_DIRS) {
    const rec = readJsonSafe(path.join(pipelineDir, 'queue', ...parts, `${depId}.json`));
    if (rec) return rec;
  }
  return null;
}

// task-sources.js isSoftDependencySatisfied: reaching done/ at all is the signal.
function softDependencyReleased(pipelineDir, depId) {
  const id = String(depId || '').trim();
  return !id || !!doneRecord(pipelineDir, id);
}

// False when a lane could not claim this adhoc/derived premium task right now. Any unexpected error counts the task (the pre-fix behaviour).
function premiumTaskClaimable(pipelineDir, task, cache) {   // cache: one Map per pass over a stage (dependency-release.js)
  try {
    if (Array.isArray(task.dependsOn) && task.dependsOn.some((id) => !dependencyReleased(pipelineDir, id, { cache }))) return false;
    if (Array.isArray(task.softDependsOn) && task.softDependsOn.some((id) => !softDependencyReleased(pipelineDir, id))) return false;
    if (unmetPrerequisiteHubs(pipelineDir, task).length > 0) return false;
  } catch { return true; }
  return true;
}

// Reviewer only: a lazily built check that a queue/review/ draft has no LIVE claim. It reuses src/review-unclaimed.js (the one claim rule, the same one
// critical-review-pick.js uses; claims live in the HOME instances dir). A failed read counts every draft as free, the pre-fix behaviour.
function reviewerFreeCheck(pipelineDir, instancesDir) {
  let free = null;
  return (name) => {
    if (free === null) {
      try { free = new Set(require('./review-unclaimed.js').unclaimedReviews(pipelineDir, instancesDir || undefined)); } catch { free = true; }
    }
    return free === true || free.has(name);
  };
}

// Is there a task in `dir` (one stage directory) with a top-level premiumPriority === true that a lane could claim? `names` are its .json files and `read`
// turns a full path into { task }: the cached reader normally, a direct read when the cache layer itself broke.
// The lane's own job list (lanes.js taskClasses) applied to a premium task, by the rule next-claimable-task.js uses. A lane with a list may claim only a
// task of an allowed source. Outside its list a task is still counted when the capability probe would OFFER it (the same probeSelected call
// next-claimable-task.js makes, and only in enforce mode, where that call offers it). A task whose source does not resolve is counted as before.
// Returns null when no list applies: a role other than worker, no lane, an unknown lane, a lane without a taskClasses list, or a cloud lane.
// The lane is looked up once per call (laneClaimFilter is called once per hasPremium / premiumProjects call).
let laneListWarned = false;
function laneClaimFilter(role, lane) {
  if (role !== 'worker' || !lane) return null;
  let rec = null;
  try { rec = require('./lanes.js').laneById(lane); } catch (e) {
    if (!laneListWarned) { laneListWarned = true; process.stderr.write(`pool-projects: cannot read lane ${lane}'s taskClasses (${e && e.message}); counting its premium work as for a lane without a list\n`); }
    return null;
  }
  if (!rec || !Array.isArray(rec.taskClasses) || rec.provider === 'cloud') return null;
  return (task, pipelineDir, instancesDir) => {
    let source = null;
    try { source = require('./task-source-registry.js').resolveSourceName(task); } catch { return true; }
    if (typeof source !== 'string' || !source) return true;
    if (require('./lanes.js').laneAllowsSource(rec, source)) return true;
    return probeWouldOffer(rec, task, source, pipelineDir, instancesDir);
  };
}

// The capability probe as next-claimable-task.js runs it. Outside enforce mode a probed task is only logged, never offered. Any error means not offered.
function probeWouldOffer(lane, task, source, pipelineDir, instancesDir) {
  try {
    const capRouting = require('./capability-routing.js');
    const cfg = capRouting.routingConfig();
    if (!cfg || cfg.mode !== 'enforce') return false;
    const rows = capRouting.cachedScorecard(pipelineDir, cfg);
    const degraded = require('./lane-health.js').laneDegraded(instancesDir, lane.id);
    return !!capRouting.probeSelected({ task, source, registered: require('./task-source-registry.js').getRegisteredSource(source), lane, lanes: require('./lanes.js').getLanes(), rows, cfg, degraded });
  } catch { return false; }
}

function stageHasPremium(pipelineDir, stage, dir, names, read, open = null, allow = null) {
  const cache = new Map();
  for (const name of names) {
    const { task } = read(path.join(dir, name));
    if (!task || task.premiumPriority !== true) continue;
    if (GATED_PREMIUM_STAGES.has(stage) && !premiumTaskClaimable(pipelineDir, task, cache)) continue;
    if (allow && !allow(task)) continue;   // the lane's own job list (laneClaimFilter): a task it may not claim does not hold the tie
    if (open && !open(name)) continue;   // a reviewer does not take a draft another live reviewer has claimed   // gated premium work does not hold the tie
    return true;
  }
  return false;
}

// True when a task in one of the role's stages has a top-level premiumPriority === true -- the same test as lib/task-selection.js
// hasPremiumPriorityInQueue (not required from there: that module loads the config and source registry, and this one is called from
// bash every tick). Unreadable dirs and corrupt/partial files are skipped; never throws. Each stage directory is read through the RAM cache
// (queue-cache.js): a tick that finds the directory unchanged reads no task file. Measured on wok 2026-10-28: pending/ held 3576 files / 58 MB and a
// cold-cache pass over them took 44 s. A task edited in place (rather than added or removed) is noticed within the cache's REVALIDATE_MS. If the cache
// layer itself throws, that stage is read directly, as it was before the cache existed.
function hasPremium(pipelineDir, { role = 'worker', lane = null, instancesDir = null, claimFilter = undefined } = {}) {
  const open = role === 'reviewer' ? reviewerFreeCheck(pipelineDir, instancesDir || process.env.AGENT_MANAGER_INSTANCES_DIR || null) : null;
  if (!pipelineDir) return false;
  // The lane's job list is read once here (not once per task); claimFilter is passed in by premiumProjects so it is read once per pool call.
  const filter = claimFilter === undefined ? laneClaimFilter(role, lane) : claimFilter;
  const allow = filter ? (task) => filter(task, pipelineDir, instancesDir || process.env.AGENT_MANAGER_INSTANCES_DIR || null) : null;
  for (const stage of premiumStageDirs(role, lane)) {
    const dir = path.join(pipelineDir, 'queue', stage);
    let found = false;
    try {
      const cache = openQueueCache(dir);
      found = stageHasPremium(pipelineDir, stage, dir, cache.names(), (full) => readTaskCached(cache, full), open, allow);
      cache.save();
    } catch {
      try {
        const names = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
        found = stageHasPremium(pipelineDir, stage, dir, names, (full) => readTaskCached(null, full), open, allow);
      } catch { found = false; }   // an unreadable stage holds no premium work
    }
    if (found) return true;
  }
  return false;
}

// State key for premium reach: per lane for a worker (a premium task another lane may take is not this lane's backoff), per role otherwise.
function premiumRoleKey(role = 'worker', lane = null) {
  return role === 'worker' && lane ? `premium-worker:${lane}` : `premium-${role}`;
}

// -> registered projects (active excluded) holding a premium task for `role` (and `lane`), least-recently-premium-borrowed first.
function premiumProjects({ role = 'worker', lane = null, projectsPath = PROJECTS_PATH, active, stateFile = statePath(), now = new Date(), includeBackedOff = false, instancesDir = null } = {}) {
  if (!premiumReachEnabled()) return [];
  const state = readState(stateFile);
  const key = premiumRoleKey(role, lane);
  const claimFilter = laneClaimFilter(role, lane);   // the lane's job list, read once for this pool call
  // The claims are always in the HOME instances dir: an explicit option, else AGENT_MANAGER_INSTANCES_DIR, else <AGENT_MANAGER_PIPELINE_DIR>/instances (the scripts/orc-common.sh default). Never a per-project folder.
  const claimsDir = instancesDir || process.env.AGENT_MANAGER_INSTANCES_DIR || (process.env.AGENT_MANAGER_PIPELINE_DIR ? path.join(process.env.AGENT_MANAGER_PIPELINE_DIR, 'instances') : null);
  const out = eligibleEntries({ projectsPath, active, requirePool: false })
    .filter((p) => includeBackedOff || !backedOff(state, key, p.pipe, now))
    .filter((p) => hasPremium(p.pipelineDir, { role, lane, instancesDir: claimsDir, claimFilter }));
  return orderByLastBorrowed(out, state, key);
}

// Records a premium borrow (order + clears its backoff) and writes one 'premium-borrow' event to the HOME project's pipeline history, the
// durable trail of every time a premium task outside the active project was worked. Best-effort.
function markPremiumBorrowed(pipelineDir, { role = 'worker', lane = null, homePipelineDir = null, now = new Date(), file = statePath(), projectsPath = PROJECTS_PATH } = {}) {
  markBorrowed(pipelineDir, { now, file, role: premiumRoleKey(role, lane) });
  if (!homePipelineDir) return;
  try {
    const entry = readProjects(projectsPath).find((e) => e && e.pipelineDir && real(e.pipelineDir) === real(pipelineDir));
    require('./pipeline-history.js').logPipelineEvent(homePipelineDir, 'premium-borrow', {
      role, lane: lane || null, project: (entry && entry.label) || path.basename(pipelineDir), pipelineDir,
    });
  } catch { /* best-effort audit trail */ }
}

// A premium borrow that took nothing (e.g. the task is restricted to another lane) backs that project off for this role/lane.
function markPremiumEmpty(pipelineDir, { role = 'worker', lane = null, now = new Date(), file = statePath(), ttlMs = emptyBackoffMs() } = {}) {
  markEmpty(pipelineDir, { now, file, ttlMs, role: premiumRoleKey(role, lane) });
}

// Borrow tasks from a specific project. `project` is one of the objects returned by poolProjects() / registeredProjects() / premiumProjects()
// (shape: { label, repoRoot, pipelineDir, domainsPath, applyRepoRoot, grepDirs }). `opts` accepts:
//   - onlyCritical: when true, only return tasks covered by ANY item of the critical list (critical-state.js readCriticalList: a listed task, a piece
//     of its hub, or a task of a listed feature), ordered by list position (item 1's rows first), then mtime/id.
//   - criticalTaskId: optional extra task id, added to the list when it is not already listed.
//   - criticalPipelineDir: optional dir the list is read from (default the HOME pipeline, AGENT_MANAGER_PIPELINE_DIR).
// Returns an array of task objects read from the project's queue (pending, review, adhoc stages in that order). Empty array when the project has no
// claimable work or when onlyCritical is true and no task is covered by a listed item (or nothing is listed).
//
// ---- stalled reviews (2026-11-10) ----
// A record can sit in some project's queue/review/ with nobody reviewing it: 2026-11-10 a premium pf-backend record waited 22+ minutes because every reviewer
// daemon was yielding its tick to host memory pressure (the broker marker said tight/critical), and NOTHING said so. stalledReviews lists the records that have
// waited at least `minAgeMs` (default 10 min) with no live review claim, in the home project and every registered one; noteStalledReviews writes ONE
// 'review-stalled' history event on that record's project (with the reason the caller knows) and one log line per record per hour. It piggybacks on the reviewer
// daemon's own tick (no timer of its own), never moves or edits a record, and never throws.
const STALL_MIN_AGE_MS = 10 * 60 * 1000;
const STALL_NOTE_EVERY_MS = 60 * 60 * 1000;

function claimIsLive(claimDir, name) {
  try {
    const owner = fs.readFileSync(path.join(claimDir, `${name}.d`, 'owner'), 'utf8').trim().split(/\s+/)[0];
    const pid = Number(owner);
    if (!Number.isInteger(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !!(e && e.code === 'EPERM');   // the process exists but is not ours: still a live claim
  }
}

function stalledReviews({ homePipelineDir = null, projectsPath = PROJECTS_PATH, claimDir = null, now = new Date(), minAgeMs = STALL_MIN_AGE_MS } = {}) {
  const out = [];
  try {
    const projects = readProjects(projectsPath).filter((e) => e && e.pipelineDir).map((e) => ({ pipelineDir: e.pipelineDir, label: e.label || path.basename(e.pipelineDir) }));
    if (homePipelineDir && !projects.some((e) => real(e.pipelineDir) === real(homePipelineDir))) projects.unshift({ pipelineDir: homePipelineDir, label: path.basename(homePipelineDir) });
    const seen = new Set();
    for (const proj of projects) {
      const key = real(proj.pipelineDir);
      if (seen.has(key)) continue;
      seen.add(key);
      const dir = path.join(proj.pipelineDir, 'queue', 'review');
      let names = [];
      try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { continue; }
      for (const name of names) {
        let ageMs;
        try { ageMs = now.getTime() - fs.statSync(path.join(dir, name)).mtimeMs; } catch { continue; }
        if (!(ageMs >= minAgeMs)) continue;
        if (claimDir && claimIsLive(claimDir, name)) continue;
        let premium = false;
        try { premium = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')).premiumPriority === true; } catch { /* unreadable: still reported */ }
        out.push({ pipelineDir: proj.pipelineDir, label: proj.label, file: name, ageMs: Math.round(ageMs), premium });
      }
    }
  } catch { /* never throws */ }
  return out;
}

function noteStalledReviews({ reason = 'unknown', homePipelineDir = null, projectsPath = PROJECTS_PATH, claimDir = null, stateFile = null, now = new Date(), minAgeMs = STALL_MIN_AGE_MS, noteEveryMs = STALL_NOTE_EVERY_MS, log = console.log } = {}) {
  const noted = [];
  try {
    // The once-per-record-per-hour decision is a per-record CLAIM taken with an atomic mkdir in a stalled-reviews directory next to the state file (2026-11-10:
    // two reviewer daemons ticking together both read the old JSON state and both wrote the event). A claim younger than noteEveryMs means another process
    // already noted that record; an older one is replaced by renaming it away first (rename is atomic, so only one process wins the replacement).
    const file = stateFile || path.join(path.dirname(statePath()), 'stalled-reviews.json');
    const claims = path.join(path.dirname(file), 'stalled-reviews');
    try { fs.mkdirSync(claims, { recursive: true }); } catch { /* the mkdir below fails and the record is skipped */ }
    const stalled = stalledReviews({ homePipelineDir, projectsPath, claimDir, now, minAgeMs });
    const claimName = (r) => crypto.createHash('sha1').update(`${real(r.pipelineDir)}/${r.file}`).digest('hex').slice(0, 24);
    const live = new Set(stalled.map(claimName));
    try {
      for (const n of fs.readdirSync(claims)) if (!live.has(n) && !n.includes('.')) fs.rmSync(path.join(claims, n), { recursive: true, force: true });   // a record that moved on is forgotten, so a later stall is noted again
    } catch { /* best-effort */ }
    for (const r of stalled) {
      const mine = path.join(claims, claimName(r));
      let won = false;
      try { fs.mkdirSync(mine); won = true; } catch (e) {
        if (!e || e.code !== 'EEXIST') continue;
        let ageMs = 0;
        try { ageMs = now.getTime() - fs.statSync(mine).mtimeMs; } catch { continue; }
        if (ageMs < noteEveryMs) continue;   // another process (or an earlier tick) noted it within the hour
        const gone = `${mine}.old-${process.pid}-${Date.now()}`;
        try { fs.renameSync(mine, gone); } catch { continue; }   // somebody else replaced it first
        try { fs.rmSync(gone, { recursive: true, force: true }); } catch { /* best-effort */ }
        try { fs.mkdirSync(mine); won = true; } catch { continue; }
      }
      if (!won) continue;
      try { fs.utimesSync(mine, now, now); } catch { /* the claim still holds */ }
      const minutes = Math.round(r.ageMs / 60000);
      require('./pipeline-history.js').logPipelineEvent(r.pipelineDir, 'review-stalled', { file: r.file, ageMinutes: minutes, premium: r.premium, reason, project: r.label });
      log(`[review-stalled] ${r.label}: ${r.file} has waited ${minutes} min for a review${r.premium ? ' (premium)' : ''}; reason: ${reason}`);
      noted.push(r);
    }
  } catch { /* never throws */ }
  return noted;
}

// Premium reviews under tight memory pressure (owner decision 2026-11-10: "premium reviews can run under tight pressure"). The reviewer daemon used to yield
// its whole tick whenever the memory-pressure marker said tight or critical, so a premium review waited 77 minutes. Now a TIGHT marker (never critical) lets
// the reviewer run when a premium review is waiting: premium items only, one per tick (scripts/review-runner.sh). Kill switch
// AGENT_MANAGER_PREMIUM_REVIEW_UNDER_TIGHT=false restores the old answer. Pure so it can be tested; the shell reaches it through --premium-under-pressure.
function premiumMayRunUnderPressure({ state, hasPremiumReview, env = process.env } = {}) {
  if (String((env || {}).AGENT_MANAGER_PREMIUM_REVIEW_UNDER_TIGHT || '').toLowerCase() === 'false') return false;
  return state === 'tight' && hasPremiumReview === true;
}

// -> { set: {KEY: value}, unset: [KEY] } for running ONE invocation in `project`'s context from a lane whose home instances dir is
// `homeInstancesDir`. AGENT_MANAGER_APPLY_MODE is set to 'dedicated' or 'in-place' only when project.applyMode is exactly that value; otherwise it is unset and the env default decides.
function poolEnvFor(project, homeInstancesDir) {
  const set = {
    AGENT_MANAGER_REPO_ROOT: project.repoRoot,
    AGENT_MANAGER_PIPELINE_DIR: project.pipelineDir,
    AGENT_MANAGER_DOMAINS_PATH: project.domainsPath,
    AGENT_MANAGER_INSTANCES_DIR: homeInstancesDir,
    AGENT_MANAGER_BORROWING_FROM: project.label,
  };
  const unset = [];
  if (project.applyRepoRoot) set.AGENT_MANAGER_APPLY_REPO_ROOT = project.applyRepoRoot; else unset.push('AGENT_MANAGER_APPLY_REPO_ROOT');
  const applyMode = project.applyMode;
  if (applyMode === 'dedicated' || applyMode === 'in-place') set.AGENT_MANAGER_APPLY_MODE = applyMode; else unset.push('AGENT_MANAGER_APPLY_MODE');   // exact match only: any other value (or none) is cleared so an inherited value cannot carry over; the env default decides
  if (project.grepDirs) set.AGENT_MANAGER_GREP_DIRS = project.grepDirs; else unset.push('AGENT_MANAGER_GREP_DIRS');
  return { set, unset };
}

// The same thing as argv for `env` (one token per element): ['-u','KEY', ..., 'KEY=value', ...].
function poolEnvArgs(project, homeInstancesDir) {
  const { set, unset } = poolEnvFor(project, homeInstancesDir);
  return [...unset.flatMap((k) => ['-u', k]), ...Object.entries(set).map(([k, v]) => `${k}=${v}`)];
}

// borrowFromProject(project, opts) -> [{ id, state: 'pending', path, project }] for one registered project's queue (pending, review, adhoc stages), oldest-first (file mtime,
// then id). `project` is either a repo root string (looked up via registeredProjects) or a project object with pipelineDir. opts.onlyCritical keeps only the tasks isCritical() covers for EVERY item of
// readCriticalList() (plus opts.criticalTaskId when given), sorted by criticalRank so the first-listed item is borrowed first. opts.projectsPath overrides projects.json. An unknown or unregistered project, or an unreadable queue, returns [] and never throws.
//
// When onlyCritical is true and the borrow fails to find any matching task, a 'critical-borrow-failed' history event is written to the HOME project's
// pipeline history (the project the lane is running under, not the project it tried to borrow from). The event carries criticalTaskId, criticalProject,
// homeProject, and timestamp fields. Best-effort: never breaks the caller.
function borrowFromProject(project, opts = {}) {
  try {
    let entry;
    if (project && typeof project === 'object' && project.pipelineDir) {
      // project is a project object with pipelineDir
      entry = { pipelineDir: project.pipelineDir, repoRoot: project.repoRoot, label: project.label };
    } else {
      // project is a repo root string, look it up
      const want = real(String(project || ''));
      entry = registeredProjects({ projectsPath: opts.projectsPath, active: opts.active }).find((p) => real(p.repoRoot) === want);
      if (!entry) return [];
    }
    const { onlyCritical = false, criticalTaskId = null } = opts;
    const stages = ['pending', 'review', 'adhoc'];
    const rows = [];
    for (const stage of stages) {
      const dir = path.join(entry.pipelineDir, 'queue', stage);
      let names;
      try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { continue; }
      for (const name of names) {
        const file = path.join(dir, name);
        let rec;
        try { rec = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
        if (!rec || typeof rec !== 'object') continue;
        let mtime = 0;
        try { mtime = fs.statSync(file).mtimeMs; } catch { /* keep 0 */ }
        rows.push({ id: String(rec.id || name.replace(/\.json$/, '')), rec, file, mtime });
      }
    }
    rows.sort((a, b) => a.mtime - b.mtime || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    let picked = rows;
    let criticalList = [];
    if (onlyCritical) {
      const { readCriticalList, criticalRank, compareCriticalRank } = require('./critical-state.js');
      // The critical list is global (one file for the machine, or the HOME pipeline's instances dir), never the borrowed project's own.
      const listDir = opts.criticalPipelineDir || process.env.AGENT_MANAGER_PIPELINE_DIR || process.env.AGENT_MANAGER_REPO_ROOT;
      criticalList = readCriticalList(listDir);
      if (criticalTaskId && !criticalList.some((item) => item.type === 'task' && item.id === String(criticalTaskId))) {
        criticalList = [...criticalList, { type: 'task', id: String(criticalTaskId) }];
      }
      if (!criticalList.length) return [];
      const ctx = { pipelineDir: entry.pipelineDir, cache: new Map() };
      // Rank each row by the first listed item isCritical() says covers it (Infinity = not covered, dropped); Array#sort is stable, so equal ranks keep
      // the mtime-then-id order.
      picked = rows
        .map((r) => ({ r, rank: criticalRank({ ...r.rec, id: r.id }, criticalList, ctx) }))
        .filter((x) => x.rank !== Infinity)
        .sort((a, b) => compareCriticalRank(a.rank, b.rank))
        .map((x) => x.r);
    }
    const tasks = picked.map((r) => ({ id: r.id, state: 'pending', path: r.file, project: entry.repoRoot }));
    if (onlyCritical && tasks.length === 0 && criticalList.length) {
      // Borrow failed: could not find any task matching the critical slot in this project.
      // Write a history event to the home project so the failure is visible alongside other audit trails.
      try {
        const homePipelineDir = process.env.AGENT_MANAGER_PIPELINE_DIR;
        if (homePipelineDir) {
          const homeProject = readProjects().find((e) => e && e.pipelineDir && real(e.pipelineDir) === real(homePipelineDir));
          require('./history.js').logHistoryEvent(homePipelineDir, 'critical-borrow-failed', {
            criticalTaskId: criticalTaskId || criticalList[0].id,
            criticalIds: criticalList.map((item) => item.id),
            criticalProject: entry.label || path.basename(entry.pipelineDir),
            homeProject: (homeProject && (homeProject.label || path.basename(homePipelineDir))) || path.basename(homePipelineDir),
            timestamp: new Date().toISOString(),
          });
        }
      } catch { /* best-effort audit trail */ }
    }
    return tasks;
  } catch { return []; }
}

// Pure ordering for the housekeeping pass and --next: groups pipes into critical, premium, changed, rest (first group that applies wins) and sorts
// each group by facts[key].lastPass ascending, then by original index. facts is a Map or plain object keyed by pipe.pipe || pipe.pipelineDir || pipe.
// A pipe with no facts entry lands in rest. A missing or non-numeric lastPass sorts after every present one (ties keep index order).
// Does not mutate pipes or facts; returns a new array.
function orderPoolPipes(pipes, facts) {
  if (!Array.isArray(pipes)) throw new TypeError('orderPoolPipes: pipes must be an array');
  const lookup = (key) => {
    if (facts instanceof Map) return facts.get(key);
    return facts && typeof facts === 'object' ? facts[key] : undefined;
  };
  const groups = { critical: [], premium: [], changed: [], rest: [] };
  pipes.forEach((pipe, index) => {
    const key = pipe && typeof pipe === 'object' ? (pipe.pipe || pipe.pipelineDir || pipe.id) : pipe;
    const fact = lookup(key) || {};   // no facts entry: rest
    let group = 'rest';
    if (fact.critical) group = 'critical';
    else if (fact.premium) group = 'premium';
    else if (fact.changed) group = 'changed';
    const raw = fact.lastPass;
    const last = Number.isFinite(raw) ? raw : (typeof raw === 'string' && Number.isFinite(Date.parse(raw)) ? Date.parse(raw) : Infinity);
    groups[group].push({ pipe, index, last });
  });
  const byLastPass = (a, b) => (a.last === b.last ? a.index - b.index : (a.last < b.last ? -1 : 1));
  return [
    ...groups.critical.sort(byLastPass),
    ...groups.premium.sort(byLastPass),
    ...groups.changed.sort(byLastPass),
    ...groups.rest.sort(byLastPass),
  ].map((x) => x.pipe);
}

// Facts for one pipe entry, read by the housekeeping pass. Impure: reads critical-state.json (through readCriticalList), the queue/blocked folder and the
// pass stamp. Never throws.
//   critical: the critical list names an item for this pipeline.
//   premium:  queue/blocked holds a task with premiumPriority === true.
//   changed:  queue/ was modified after the stamp's time. The stamp is line 1 of <pipelineDir>/pool-pass-stamp (an ISO time of the last visit). A missing or
//             unreadable stamp counts as changed, so a new pipe is never starved.
//   lastPass: the stamp time in ms, or null when there is no usable stamp.
function readPoolPassFacts(entry) {
  const facts = { critical: false, premium: false, changed: true, lastPass: null };
  try {
    const pipelineDir = entry && entry.pipelineDir;
    if (!pipelineDir) return facts;
    try {
      const { readCriticalList } = require('./critical-state.js');
      facts.critical = readCriticalList(pipelineDir).length > 0;
    } catch (e) { facts.factsError = `critical: ${e && e.message}`; }
    try {
      const dir = path.join(pipelineDir, 'queue', 'blocked');
      facts.premium = fs.readdirSync(dir).some((n) => {
        if (!n.endsWith('.json')) return false;
        try { const t = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); return !!t && t.premiumPriority === true; } catch { return false; }
      });
    } catch { /* no blocked folder: no premium work held there */ }
    try {
      const line1 = fs.readFileSync(path.join(pipelineDir, 'pool-pass-stamp'), 'utf8').split('\n')[0].trim();
      const at = Date.parse(line1);
      if (Number.isFinite(at)) {
        facts.lastPass = at;
        facts.changed = fs.statSync(path.join(pipelineDir, 'queue')).mtimeMs > at;
      }
    } catch { /* no stamp: changed stays true */ }
    return facts;
  } catch (e) {
    return { ...facts, factsError: String(e && e.message) };
  }
}

// Ordering for one visit of the housekeeping pass. Keeps only the entries whose key is in `visited` (an array or Set of pipe keys, the same key
// orderPoolPipes uses), builds facts with readFacts(entry) once per kept entry, and returns orderPoolPipes(kept, facts). The caller calls it again with the
// grown `visited` set, so the order can change mid-pass. readFacts is injected so tests never touch live files. Does not mutate its arguments.
function poolPassOrder(entries, visited, readFacts) {
  if (!Array.isArray(entries)) throw new TypeError('poolPassOrder: entries must be an array');
  if (typeof readFacts !== 'function') throw new TypeError('poolPassOrder: readFacts must be a function');
  const seen = visited instanceof Set ? visited : new Set(visited || []);
  const keyOf = (e) => (e && typeof e === 'object' ? (e.pipe || e.pipelineDir || e.id) : e);
  const kept = entries.filter((e) => seen.has(keyOf(e)));
  const facts = new Map();
  for (const e of kept) facts.set(keyOf(e), readFacts(e));
  return orderPoolPipes(kept, facts);
}

module.exports = {
  enabled, poolProjects, poolEnvFor, orderPoolPipes, readPoolPassFacts, poolPassOrder, poolEnvArgs, borrowFromProject, markBorrowed, markEmpty, readProjects, PROJECTS_PATH,
  registeredProjects, premiumReachEnabled, premiumStageDirs, hasPremium, premiumTaskClaimable, dependencyReleased, premiumProjects, markPremiumBorrowed, markPremiumEmpty,
  stalledReviews, noteStalledReviews, STALL_MIN_AGE_MS, premiumMayRunUnderPressure,
};

if (require.main === module) {
  // node src/pool-projects.js --list                  JSON [{label, repoRoot, pipelineDir, ...}] in borrow order
  // node src/pool-projects.js --labels                pipelineDir of each borrowable project, one per line, in borrow order (empty-backoff excluded)
  // node src/pool-projects.js --env-args <label|pipelineDir> <homeInstancesDir>   one `env` argv token per line (pool or other registered project)
  // node src/pool-projects.js --mark <pipelineDir>    record a borrow
  // node src/pool-projects.js --premium-projects <role> [lane]       pipelineDir of each registered project holding premium work for role, one per line
  // node src/pool-projects.js --has-premium <pipelineDir> <role> [lane]   exit 0 when that project holds premium work for role, else 1
  // node src/pool-projects.js --mark-premium <pipelineDir> <role> <homePipelineDir> [lane]   record a premium borrow + home history event
  // node src/pool-projects.js --mark-premium-empty <pipelineDir> <role> [lane]   back that project off for this role/lane
  const [flag, a, b, c, d] = process.argv.slice(2);
  if (flag === '--list') {
    console.log(JSON.stringify(poolProjects({ role: a || 'worker' })));
  } else if (flag === '--env-args') {
    const match = (p) => p.label === a || real(p.pipelineDir) === real(a);
    const project = poolProjects({ includeBackedOff: true }).find(match) || registeredProjects().find(match);
    if (!project) { console.error(`pool-projects: no pool project '${a}' (and no other registered project by that name)`); process.exit(1); }
    for (const token of poolEnvArgs(project, b || process.env.AGENT_MANAGER_INSTANCES_DIR || path.join(process.env.AGENT_MANAGER_PIPELINE_DIR || '', 'instances'))) console.log(token);
  } else if (flag === '--labels') {
    for (const p of poolProjects({ role: a || 'worker' })) console.log(p.pipelineDir);
  } else if (flag === '--all') {
    for (const p of poolProjects({ includeBackedOff: true })) console.log(p.pipelineDir);
  } else if (flag === '--mark') {
    markBorrowed(a, { role: b || 'worker' });
  } else if (flag === '--mark-empty') {
    markEmpty(a, { role: b || 'worker' });
  } else if (flag === '--premium-projects') {
    for (const p of premiumProjects({ role: a || 'worker', lane: b || null })) console.log(p.pipelineDir);
  } else if (flag === '--has-premium') {
    process.exit(hasPremium(a, { role: b || 'worker', lane: c || null }) ? 0 : 1);
  } else if (flag === '--mark-premium') {
    markPremiumBorrowed(a, { role: b || 'worker', homePipelineDir: c || null, lane: d || null });
  } else if (flag === '--note-stalled-reviews') {
    // node src/pool-projects.js --note-stalled-reviews <homePipelineDir> [reason]   one review-stalled event + log line per record waiting 10+ min with no live claim
    noteStalledReviews({ homePipelineDir: a, reason: b || 'unknown', claimDir: process.env.AGENT_MANAGER_INSTANCES_DIR ? path.join(process.env.AGENT_MANAGER_INSTANCES_DIR, 'review-claims') : null });
  } else if (flag === '--premium-under-pressure') {
    // node src/pool-projects.js --premium-under-pressure <homePipelineDir> <state>   exit 0 when a premium review may run under that memory-pressure state
    const waiting = hasPremium(a, { role: 'reviewer' }) || premiumProjects({ role: 'reviewer' }).length > 0;
    process.exit(premiumMayRunUnderPressure({ state: b, hasPremiumReview: waiting }) ? 0 : 1);
  } else if (flag === '--mark-premium-empty') {
    markPremiumEmpty(a, { role: b || 'worker', lane: c || null });
  } else {
    console.error('usage: pool-projects.js --list [role] | --labels [role] | --all | --env-args <label|pipelineDir> [homeInstancesDir] | --mark <pipelineDir> [role] | --mark-empty <pipelineDir> [role] | --premium-projects <role> [lane] | --has-premium <pipelineDir> <role> [lane] | --mark-premium <pipelineDir> <role> <homePipelineDir> [lane] | --mark-premium-empty <pipelineDir> <role> [lane] | --note-stalled-reviews <homePipelineDir> [reason] | --premium-under-pressure <homePipelineDir> <state>');
    process.exit(2);
  }
}
