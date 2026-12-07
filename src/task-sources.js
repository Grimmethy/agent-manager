'use strict';

// Picks the next unit of work for the drafting daemon. The local model has no filesystem
// access, so every task JSON written here is self-contained: it embeds the actual file
// text a prompt will need, rather than a path the model could never read on its own.
//
// This package ships 10 generic, project-agnostic sources at priorities
// 10/20/40/70/71/80/81/82/85/90. Priorities 30/50/60 are deliberately left open -- a consumer
// project registers its own domain-specific sources there via registerTaskSource (see
// README.md), so the combined priority order reads as one coherent backlog without
// renumbering anything.

const fs = require('fs');
const { sharedInstancesDir } = require('./instances-dir.js');
const { generationThrottled, makeGenerationBlocker, liveLaneCount } = require('./generation-throttle.js');
const path = require('path');
const crypto = require('crypto');
const { execSync, execFileSync } = require('child_process');
const { detectDefaultBranch } = require('./git-runner.js');
const { registerTaskSource, getRegisteredSources, getRegisteredSource, resolveSourceName } = require('./task-source-registry.js');
const { reasoningTierFor } = require('./model-provider.js');
const { sourceEligibleHere } = require('./lib/source-scope.js');
const { registerModelProfile } = require('./model-profile-registry.js');
const { getConfig } = require('./config.js');
const { findExistingWorkForEntry, linkEntryToExistingWork } = require('./brain-dump-existing-work.js');
const { logPipelineEvent } = require('./pipeline-history.js');
const { writeJsonAtomicSync: writeBrainDumpAtomic } = require('./atomic-write.js');
const { rotationDemoted } = require('./premium-rotation.js');
const { readCritical, isCritical, compareCritical } = require('./critical-state.js'); // the one critical task or feature: before premium, as in next-claimable-task.js
const { rankForTask, compareFeatureBand } = require('./feature-rank.js'); // the claim order's band rule, shared with next-claimable-task.js (FF-1/1d)
const { isSilentNoop } = require('./silent-noop.js'); // a noop that built nothing never releases dependents (shared with hub-priority.js)
const { QUEUE_STATES, taskIdExistsInQueue, taskIdHeldOnlyByFinishedTask } = require('./queue-presence.js'); // the queue-presence cluster lives in its own leaf (roadmap P2); taskIdExistsInQueue is re-exported below
const { nextCandidateFulfillmentTask, windowFetchedFileContent } = require('./sdk/candidate-fulfillment.js');
const { applyArchDiscoveryCandidates, applyForensicsReport, applyDebriefReport, applyCapabilityDebriefReport, applySecondBrainOpportunities } = require('./apply-group-a.js');
const { applyProductSpecOutline, OUTLINE_DOC_TITLE } = require('./product-spec-assembly.js');
const { applyAdhocDiff } = require('./apply-adhoc-diff.js');
const { isOnline } = require('./connectivity-check.js');
const { appendHistoryEvent } = require('./task-history.js');
const { DEFAULT_HUB_ORDER } = require('./hub-priority.js');
const { unmetPrerequisiteHubs } = require('./hub-prerequisites.js');
const derivedGate = require('./derived-gate.js');
const { findAuditClusters, buildAuditTask } = require('./pipeline-self-audit.js');
const pipelineForensics = require('./pipeline-forensics.js');
const debriefBundle = require('./debrief-bundle.js');
const driftFix = require('./drift-fix.js');
const { buildForensicBundle, findTaskRecordById } = require('./forensic-bundle.js');
const { findStalenessCandidates, buildStalenessAuditTask, pickFairCandidate } = require('./staleness-audit.js');
const { applyStalenessAuditVerdict } = require('./staleness-auto-archive.js');
const { incrementJobTypeCounter } = require('./job-type-counters.js');
const { runGroundingCheck: runDeepDiveGroundingCheck } = require('./deep-dive-grounding-check.js');
const { runSoWhatCitationCheck: runPipelineDebriefSoWhatCheck } = require('./pipeline-debrief-so-what-check.js');
const { runPremiseCheckAsPostImplement } = require('./candidate-premise-check.js');
const { listHeldTasksFifo, deriveResolveIdentity, selfHealResolveDeadlock, buildResolveTask } = require('./lib/task-resolve.js');
const { taskPriority } = require('./lib/task-priority.js');
const { markPipelineHealthAuditChecked, markUiVisibilityAuditChecked, coverageEntryActiveLocal, markPipelineDebriefReported } = require('./lib/task-audit.js');
const { nextProductSpecSectionTask, getNextTask, setPreemptLoaders } = require('./lib/task-selection.js'); setPreemptLoaders({ nextAdhocTask, nextDerivedTask }); // registered here (hoisted declarations) so lib/task-selection.js need not require this file

function slugifyForId(str) {
  return str.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '').replace(/[^a-z0-9]+/g, '-');
}

function readIfExists(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

// Dependency ordering for queue/adhoc/ (2026-08-22, Grimmethy: "We need some systematic
// way to prioritize what order adhoc tasks get completed in. Those with dependencies on
// new adhoc tasks are absolutely going to need to be done after the dependency is
// completed" -- confirmed live, twice in one session: an adhoc task's diff going stale
// because a DIFFERENT adhoc task's fix landed on the same file after it was drafted, and
// a separate adhoc task repeatedly blocking on exactly the infra-failure class another
// already-queued adhoc task exists to fix).
//
// "Satisfied" means MERGED, not just done -- reaching queue/done/ only means a task's
// branch was pushed, not merged; every adhoc draft's git worktree starts from
// origin/<mainBranch> (adhoc-agentic-draft.js), so a dependency's real code change isn't
// actually visible to a dependent task's fresh checkout until a human merges it (the
// dashboard's Unmerged Branches tab, api_git_merge_branch -- which stamps mergedAt on the
// dependency's own task record the moment that happens; see its own comment). Checking
// queue/done/ alone would let a dependent task draft against code that doesn't have the
// dependency's fix yet, reproducing the exact staleness bug this feature exists to
// prevent.
// Process-lifetime memo: nextAdhocTask() calls isDependencySatisfied() once per unclaimed
// adhoc candidate per source-generator tick, so an un-memoized git call per check would be
// a subprocess per candidate per tick. A dep that's on main stays on main; a dep that
// isn't will be re-checked on the NEXT process (the watchdog re-execs node per sweep), so
// caching only the positive answer for the process lifetime is safe and enough.
const _depOnMainBranchMemo = new Map();

function depWorkIsOnMainBranch(repoRoot, depId) {
  if (_depOnMainBranchMemo.get(depId)) return true;
  let onMain = false;
  try {
    const mainBranch = detectDefaultBranch(repoRoot);
    // Every apply-task.js commit carries a `Task: <id> (<domain>/<source>)` trailer (see
    // its commitMessage). If origin/<mainBranch> has a commit with this task's trailer,
    // the dependency's code really is merged -- whether or not `mergedAt` was ever stamped
    // (a hand-merge via `git` in a worktree, rather than the dashboard's merge button,
    // never stamps it) and whether or not the agent/<id> branch still exists (it's
    // deleted on merge). --fixed-strings so the id's own characters aren't a regex.
    const out = execFileSync('git', [
      '-C', repoRoot, 'log', `origin/${mainBranch}`, '-n', '1',
      '--fixed-strings', `--grep=Task: ${depId} (`, '--format=%H',
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 }).trim();
    onMain = out.length > 0;
  } catch {
    onMain = false; // no repoRoot, git missing, origin ref not fetched -- treat as unsatisfied
  }
  if (onMain) _depOnMainBranchMemo.set(depId, true);
  return onMain;
}

// Terminal dispositions meaning "no code is EVER coming from this specific task record,
// but the underlying need is considered resolved" -- 2026-09-19, [[ghost-in-the-machine]]
// incident (concept-ghost-in-the-machine-0dbeea): before this, the ONLY two signals
// isDependencySatisfied recognized were `mergedAt` and `stacked.branch` -- so a
// dependency resolved through ANY other real terminal path (a human manually marking a
// stuck needs-clarification task done, a review dismissing a false positive, an apply
// concluding no change was needed) left every dependent waiting for a merge that would
// never happen. Confirmed live: two real tasks sat completely untouched for 6-9 days
// this way -- the dashboard's "mark as done" action (routes/task.py) moved the file to
// done/ without ever stamping a real terminalDisposition, so nothing downstream could
// tell "genuinely resolved" apart from "still blocked". Same reasoning hub-priority.js's
// SIBLING_RESOLVED_STATUSES already applies to hub sibling sequencing, applied here to
// the identical class of deadlock on a dependsOn edge instead.
const NO_CODE_COMING_DISPOSITIONS = new Set(['noop', 'dismissed', 'filed', 'abandoned', 'superseded', 'aged-out', 'recorded']);

// Default dependency-release predicate (S1 of the hub-tasks extraction, 2026-09-23) -- the
// exact checks this function inlined before the hook existed. Resolved through the
// DEPENDENCY's own registered source (its record shape decides what "released" means, e.g.
// a stacked hub kernel's own semantics), via `dependencyRelease.releaseSignals(record)` on
// that registration; falls back to this bundle when the source hasn't declared one.
// A done record that claims to be a noop for an implemented adhoc draft, but carries no branch,
// no mergedAt and no diff. Nothing ever landed, so it must not release dependents. Without this
// guard the 'noop' disposition in NO_CODE_COMING_DISPOSITIONS released them anyway.
// 2026-12-06: widened to every silent noop (src/silent-noop.js): any adhoc resolution except
// 'no-changes-needed' (null, 'implemented', 'needs-human-decision'), so a blocked or unbuilt draft
// that apply closed as 'no diff' never releases dependents.
function isEmptyImplementedNoop(record) {
  return isSilentNoop(record);
}

// Default dependency-release predicate (S1 of the hub-tasks extraction, 2026-09-23) -- the
// exact checks this function inlined before the hook existed. Resolved through the
// DEPENDENCY's own registered source (its record shape decides what "released" means, e.g.
// a stacked hub kernel's own semantics), via `dependencyRelease.releaseSignals(record)` on
// that registration; falls back to this bundle when the source hasn't declared one.
function defaultReleaseSignals(record) {
  // 'applied-direct' commits straight to main (directToMain sources) -- the code is
  // already there just as surely as a 'merged' mergedAt stamp says it is.
  if (record && (record.mergedAt || record.terminalDisposition === 'applied-direct')) return true;
  if (isEmptyImplementedNoop(record)) return false;
  if (record && NO_CODE_COMING_DISPOSITIONS.has(record.terminalDisposition)) return true;
  // Stacked file-decompose child (file-decompose-to-hub.js `mode: 'stacked'`): the whole
  // stack commits onto ONE shared branch and merges to main as a single unit later, so a
  // per-step merge to main is NEVER the release signal for the next step. Reaching
  // queue/done/ means this move's diff is committed on the shared branch -- that IS "the
  // previous step is done", which is all the next step waits on.
  if (record && record.stacked && record.stacked.branch) return true;
  return false;
}

const DEFAULT_DEPENDENCY_RELEASE = { releaseSignals: defaultReleaseSignals };

function releaseSignalsForRecord(record) {
  try {
    // A derived_task record carries domain:'adhoc' (same "drafts/applies exactly like
    // adhoc, but ranks/registers under its own name" quirk rankPriorityOfTask already
    // special-cases in next-claimable-task.js) -- resolveSourceName(record) would always
    // answer 'adhoc' and a derived_task-specific override would never be reachable.
    const registeredName = record && record.source === 'derived_task' ? 'derived_task' : resolveSourceName(record);
    const source = getRegisteredSource(registeredName);
    if (source && source.dependencyRelease && typeof source.dependencyRelease.releaseSignals === 'function') {
      return source.dependencyRelease.releaseSignals(record);
    }
  } catch { /* unresolvable source -- fall through to the default */ }
  return defaultReleaseSignals(record);
}

// A NESTED hub (a piece that was itself decomposed) keeps its record in queue/coordinating/ until the whole stacked branch merges, so it never reaches
// done/ and the lookups below can never find it (2026-10-23, chat plugin HUB0003: piece 1 became sub-hub HUB0004 with all three pieces built on the shared
// stacked branch; pieces 2-5 dependsOn it and waited for ever, 0 of 5 built). Same rule the stacked exemption in defaultReleaseSignals applies to a done/ record:
// the code is committed on the SHARED branch, which is all the next step reads. So a coordinating record that carries a stacked.branch and whose pieces are
// ALL finished (pending-merge, done, merged, applied-direct, or one of the no-code-coming dispositions) releases its dependents. Fail-closed: no record, no
// stacked branch, no pieces, or one open or blocked piece is not satisfied.
const NESTED_HUB_PIECE_DONE = new Set(['pending-merge', 'done', 'merged', 'applied-direct', 'gone', ...NO_CODE_COMING_DISPOSITIONS]);
function nestedHubBuilt(pipelineDir, depId) {
  try {
    const rec = JSON.parse(fs.readFileSync(path.join(pipelineDir, 'queue', 'coordinating', `${depId}.json`), 'utf8'));
    if (!rec || !rec.stacked || !rec.stacked.branch) return false;
    const subs = Array.isArray(rec.subTasks) ? rec.subTasks : [];
    return subs.length > 0 && subs.every((sub) => sub && typeof sub.status === 'string' && NESTED_HUB_PIECE_DONE.has(sub.status));
  } catch { return false; }
}

// Helper: does raisedFrom contain an exact "(replacement for agent/<depId>)" marker?
// Checks every occurrence with indexOf (no regex). The depId boundary is ')' or end of string.
function raisedFromNamesDep(raisedFrom, depId) {
  if (typeof raisedFrom !== 'string') return false;
  const needle = 'replacement for agent/' + depId
  let start = 0
  while (true) {
    const idx = raisedFrom.indexOf(needle, start)
    if (idx === -1) return false
    const afterIdx = idx + needle.length
    if (afterIdx === raisedFrom.length || raisedFrom[afterIdx] === ')') return true
    start = afterIdx
  }
}

// Scan queue/done (incl. _archived, _archived_no_action) for a merged adhoc-redo-* task that
// replaces the given dependency. Returns {replacementId, matchedBy} or null. Built once per
// isDependencySatisfied call -- the scan is cheap and only runs when the own-record loop fails.
// Only files whose names start with 'adhoc-redo-' are matched; a replaces-only record with a
// different filename is not found (no replaces index exists in the repo).
function findMergedReplacement(pipelineDir, depId) {
  const candidates = [
    path.join(pipelineDir, 'queue', 'done'),
    path.join(pipelineDir, 'queue', 'done', '_archived_no_action'),
  ];
  const archivedDir = path.join(pipelineDir, 'queue', 'done', '_archived');
  try {
    const months = fs.readdirSync(archivedDir).filter((entry) => {
      try { return fs.statSync(path.join(archivedDir, entry)).isDirectory(); } catch { return false; }
    });
    for (const month of months) {
      candidates.push(path.join(archivedDir, month));
    }
  } catch { /* no _archived directory -- adds nothing */ }

  for (const dir of candidates) {
    let files;
    try { files = fs.readdirSync(dir); } catch { continue; }
    for (const file of files) {
      if (!file.startsWith('adhoc-redo-')) continue;
      const filePath = path.join(dir, file);
      let data;
      try { data = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { continue; }
      if (!data || typeof data !== 'object') continue;
      if (!data.mergedAt) continue; // must be merged to release a dependency
      const raisedFrom = data.promptContext && data.promptContext.raisedFrom;
      if (raisedFromNamesDep(raisedFrom, depId)) {
        return { replacementId: data.id || file.replace(/\.json$/, ''), matchedBy: 'raisedFrom' };
      }
      if (Array.isArray(data.replaces) && data.replaces.includes(depId)) {
        return { replacementId: data.id || file.replace(/\.json$/, ''), matchedBy: 'replaces' };
      }
    }
  }
  return null;
}

function isDependencySatisfied(pipelineDir, depId) {
  const trimmed = (depId || '').trim();
  if (!trimmed) return true; // a blank/malformed entry blocks nothing -- not this function's job to validate authoring mistakes
  if (nestedHubBuilt(pipelineDir, trimmed)) return true;
  const candidates = [
    path.join(pipelineDir, 'queue', 'done', `${trimmed}.json`),
    path.join(pipelineDir, 'queue', 'done', '_archived_no_action', `${trimmed}.json`),
  ];
  // Also look in queue/done/_archived/<YYYY-MM>/<depId>.json where the daily done-archive
  // pass moves completed records. Without this the dependency gate never sees a predecessor
  // that has been archived (2026-11-09: 12 adhoc tasks in queue/adhoc/ were stuck forever
  // because their dependsOn predecessor had been moved into _archived/ by the daily pass).
  // Newest month first so the most recent archive is tried before older ones.
  const archivedDir = path.join(pipelineDir, 'queue', 'done', '_archived');
  try {
    const months = fs.readdirSync(archivedDir).filter((entry) => {
      try { return fs.statSync(path.join(archivedDir, entry)).isDirectory(); } catch { return false; }
    }).sort().reverse();
    for (const month of months) {
      const candidate = path.join(archivedDir, month, `${trimmed}.json`);
      if (fs.existsSync(candidate)) candidates.push(candidate);
    }
  } catch { /* no _archived directory -- adds nothing, fail silently */ }
  for (const candidate of candidates) {
    try {
      const data = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      if (releaseSignalsForRecord(data)) return true;
    } catch {
      // not found here, or unparseable -- try the next candidate location / fall through
    }
  }

  // Replacement-based release: a merged adhoc-redo-* task may have replaced the dependency
  // without ever being its own done record. Scan queue/done, _archived, and _archived_no_action
  // for files whose names start with 'adhoc-redo-'; a match requires mergedAt to be non-empty
  // AND either promptContext.raisedFrom === 'replacement for agent/<depId>' exactly, or
  // replaces to contain depId as a whole element. Built once per call -- cheap, on-demand code.
  // Note: only adhoc-redo-* files are scanned; a replaces-only record with another filename
  // is not matched (no replaces index exists in the repo).
  const replacement = findMergedReplacement(pipelineDir, trimmed);
  if (replacement) return true;

  // `mergedAt` isn't stamped -- but the dependency's task record IS in done/, and the work
  // may still be on origin/<mainBranch> from a hand-merge that bypassed the dashboard's
  // stamp. Reconcile against the commit trailer; stamp the record so the dashboard and
  // every later check agree. Only when the done record exists -- a dep still mid-pipeline
  // has no business being probed by git.
  let repoRoot;
  try { ({ repoRoot } = getConfig()); } catch { repoRoot = null; }
  if (repoRoot) {
    for (const candidate of candidates) {
      let data;
      try { data = JSON.parse(fs.readFileSync(candidate, 'utf8')); } catch { continue; }
      if (!data) continue;
      if (!depWorkIsOnMainBranch(repoRoot, trimmed)) return false;
      if (!data.mergedAt) {
        data.mergedAt = new Date().toISOString();
        data.mergedAtSource = 'reconciled-from-commit-trailer';
        // Close the task log too (task-disposition.js) -- a merge detected here is a real
        // terminal disposition, not just a field the dependency gate reads.
        if (data.terminalDisposition !== 'merged') {
          appendHistoryEvent(data, 'merged', `on origin/<main> (reconciled from commit trailer by the dependency gate)`);
          data.terminalDisposition = 'merged';
        }
        try { fs.writeFileSync(candidate, JSON.stringify(data, null, 2)); } catch { /* stamp is best-effort; the true return is what matters */ }
      }
      return true;
    }
  }
  return false;
}

// softDependsOn (2026-09-12, screaminggoatclubmt: "There really needs to be a better way
// to communicate this in app" -> traced a real stuck hub to a genuine deadlock: subtask 1
// dependsOn subtask 0, subtask 0's branch was deliberately left unmerged pending the
// hub's own readiness -- but the hub can't become ready until subtask 1 runs, so nothing
// can ever move without a human manually merging subtask 0 first. Confirmed live that a
// premiumPriority override does NOT help: isDependencySatisfied()'s "must be merged"
// check runs BEFORE priority is ever consulted, so a stuck dependsOn edge blocks a task
// no matter how it's prioritized. "During an unsupervised run this can never resolve
// itself" is the real failure mode dependsOn's OWN merge requirement doesn't distinguish
// from -- that requirement exists for a real, different, already-fixed bug (a dependent
// task's fresh-from-origin/<mainBranch> worktree drafting against code that doesn't have
// the dependency's actual file change yet -- see dependsOn's own comment above). Not
// every dependsOn edge is that kind: a purely SEQUENCING relationship ("confirm this
// AFTER documenting it", not "this reads a file the dependency just changed") has no such
// staleness risk -- the dependent task's own draft doesn't need the dependency's diff
// present at all, only needs to know the dependency's own work is genuinely finished.
// softDependsOn is that second kind: satisfied once the dependency reaches queue/done/ in
// ANY terminal-success form (or the stacked/shared-branch exception above), with no merge
// requirement -- the SAME "done is enough" reasoning the stacked-branch check above
// already applies, generalized to non-file-decompose hubs. dependsOn's own semantics and
// every existing caller are completely unchanged; this is a new, separate, opt-in field a
// coordinator can choose per edge, not a loosening of the existing one.
function isSoftDependencySatisfied(pipelineDir, depId) {
  const trimmed = (depId || '').trim();
  if (!trimmed) return true;
  const candidates = [
    path.join(pipelineDir, 'queue', 'done', `${trimmed}.json`),
    path.join(pipelineDir, 'queue', 'done', '_archived_no_action', `${trimmed}.json`),
  ];
  for (const candidate of candidates) {
    try {
      const data = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      if (data) return true; // reaching queue/done/ at all is the whole signal -- no mergedAt/stacked check needed
    } catch {
      // not found here, or unparseable -- try the next candidate location / fall through
    }
  }
  return false;
}

// Titles of every currently in-flight (not yet finished) task, shown to brain_dump_sort's
// classifier so it can flag a note that plainly duplicates something already queued
// (2026-08-24, pipeline hardening -- see prompts.js's brainDumpSortPlanPrompt). Scans the
// pre-drafting staging dirs (adhoc/, research/) PLUS every real QUEUE_STATE except 'done'
// (finished work re-surfacing is staleness_audit's separate concern, not a duplicate-
// filing one) and 'drafting' (per-worker claim subfolders, not simple <id>.json files --
// see taskIdExistsInQueue's own handling of that shape; the source-generator tick this
// runs on is cheap and frequent enough that missing an item mid-draft for one tick is an
// acceptable gap, not worth the extra directory-walk complexity here). Capped and
// truncated purely for prompt size -- this is context for a judgment call, not a
// database query that needs to be exhaustive.
const EXISTING_TITLES_MAX_COUNT = 60;
const EXISTING_TITLES_MAX_CHARS = 140;
function existingQueuedTaskTitles(pipelineDir) {
  const dirs = ['adhoc', 'research', ...QUEUE_STATES.filter((s) => s !== 'done' && s !== 'drafting')];
  const titles = [];
  for (const dir of dirs) {
    const full = path.join(pipelineDir, 'queue', dir);
    let entries;
    try {
      entries = fs.readdirSync(full, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (titles.length >= EXISTING_TITLES_MAX_COUNT) return titles;
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      let data;
      try {
        data = JSON.parse(fs.readFileSync(path.join(full, entry.name), 'utf8'));
      } catch {
        continue;
      }
      if (data && typeof data.title === 'string' && data.title.trim()) {
        titles.push(data.title.trim().slice(0, EXISTING_TITLES_MAX_CHARS));
      }
    }
  }
  return titles;
}

// Lightweight DAG-readiness check (agent-engine's TaskGraph pattern, adapted 2026-07-26,
// ahead of real need -- no built-in task source declares `deps` today, since every one
// generates fully independent units of work; this exists so a future task source CAN
// declare `deps: [taskId, ...]` and have the worker's claim order actually respect it, once
// running more than one worker process is a genuine throughput win rather than several
// processes contending for one loaded model).
//
// A task with no deps (the default, and every real task today) is always ready. Otherwise
// every listed dep must have reached queue/done/<depId>.json specifically -- not "exists
// anywhere in the queue" (taskIdExistsInQueue's question), a materially different question
// ("did the thing I depend on finish SUCCESSFULLY") from "is something already working on
// this exact id" (taskIdExistsInQueue's job, used to avoid re-generating a duplicate).
function isTaskReady(task, pipelineDir) {
  const deps = task && Array.isArray(task.deps) ? task.deps : [];
  if (deps.length === 0) return true;
  const doneDir = path.join(pipelineDir, 'queue', 'done');
  return deps.every((depId) => fs.existsSync(path.join(doneDir, `${depId}.json`)));
}

// CLI mode (`node task-sources.js --pending-readiness`, mirrors --priority-map): computes
// isTaskReady() for every task currently sitting in pending/, so local-worker.ps1's claim
// order can skip a not-yet-ready task without re-implementing this check in PowerShell.
function pendingReadinessMap() {
  const { pipelineDir } = getConfig();
  const pendingDir = path.join(pipelineDir, 'queue', 'pending');
  const map = {};
  let files;
  try {
    files = fs.readdirSync(pendingDir).filter((f) => f.endsWith('.json'));
  } catch {
    return map;
  }
  for (const f of files) {
    const id = f.slice(0, -'.json'.length);
    let task;
    try {
      task = JSON.parse(fs.readFileSync(path.join(pendingDir, f), 'utf8'));
    } catch {
      map[id] = true; // malformed file -- do not let a readiness bug block an otherwise-claimable task
      continue;
    }
    map[id] = isTaskReady(task, pipelineDir);
  }
  return map;
}

// --- Source: queue/adhoc/, a manually-submitted one-off task (priority 10) --------------
//
// Lets a human or an orchestrating agent hand this pipeline a specific task right now,
// outside all deterministic sources below. Submitted via queue-adhoc-task.js, which writes
// a complete task JSON into queue/adhoc/. Picks the oldest file (by mtime) whose id isn't
// already queued; a malformed file or one missing a valid id is skipped, not fatal.
// domain/source are always forced to 'adhoc'/'manual' regardless of what the file itself
// says, since a hand-edited file could claim anything -- this is the pipeline's fixed
// contract for this source.
//
// nextDerivedTask (2026-09-09, Grimmethy: "adhoc is bloated with automatically generated
// brain dump entries... a different task name and priority for tasks that are generated
// via debrief or the passive scanning/adjacent tell mechanism") reuses this exact claim
// logic against queue/derived/ -- pipeline-DERIVED follow-up work (a pipeline_debrief
// Now-What item, a side-finding). Same adhoc SHAPE (domain:'adhoc' so every draft/apply/
// grounding path is identical -- resolveSourceName() sends it down the adhoc branch), but
// source:'derived_task' so it has its own Job List row, its own priority (48, the
// self-maintenance band -- see registerTaskSource below), its own on/off toggle, and it
// is NOT `alwaysAllowed` in getNextTask() and does NOT preempt every deterministic
// source the way genuine adhoc does. next-claimable-task.js ranks it at 48, not adhoc's
// 10 + the bot penalty.
function nextAdhocLikeTask({ dir, sourceOverride }) {
  const { pipelineDir } = getConfig();
  const adhocDir = path.join(pipelineDir, 'queue', dir);
  let entries;
  try {
    entries = fs.readdirSync(adhocDir, { withFileTypes: true });
  } catch {
    return null;
  }

  // Hub-order hook (S1 of the hub-tasks extraction, 2026-09-23): looked up by this
  // directory's OWN registered name ('adhoc' or 'derived_task'), not resolveSourceName(task)
  // -- a derived_task record carries domain:'adhoc' so resolveSourceName would always answer
  // 'adhoc' and a derived_task-specific override would never be reachable from here. Falls
  // back to hub-priority.js's own default bundle (today's behaviour) when a registration
  // hasn't declared one.
  const registeredName = dir === 'derived' ? 'derived_task' : 'adhoc';
  const registered = getRegisteredSource(registeredName);
  const hubOrder = (registered && registered.hubOrder) || DEFAULT_HUB_ORDER;

  // File-decompose children (task.atomic===true, set by file-decompose-to-hub.js) are an
  // already-in-progress multi-step job -- a stuck one blocks its whole hub AND every
  // sibling still waiting on `dependsOn` -- so they jump ahead of ordinary/brain-dump adhoc
  // work within this same priority-10 lane, rather than competing purely on mtime against
  // an ever-growing organic research backlog. (2026-09-06, Grimmethy: "Give decompose
  // children a priority bump above generic adhoc/brain-dump work" -- root-caused live: a
  // stacked decompose sub-task sat ready for 25+ minutes because both reasoning-tier
  // worker lanes were saturated with older, unrelated brain-dump tasks that happened to
  // have earlier mtimes.) Parsed once here and carried through to the loop below instead
  // of re-reading each file twice.
  //
  // `premiumPriority` checked FIRST, ahead of the decompose-child bump (2026-09-08,
  // Grimmethy: "I just watched 2 tasks get picked instead of the target" -- root-caused
  // live: this sort never looked at premiumPriority at all, only atomic/mtime, so the
  // operator-set "keep this at the front of the WHOLE queue" flag
  // (next-claimable-task.js's own header comment on the field, and its
  // `if (task.premiumPriority) return -Infinity` in the OTHER selection path used by the
  // dashboard/dropdown) was silently inert on the actual automatic claim path every
  // worker tick calls. Confirmed live: `nextAdhocTask()` returned a plain, non-premium
  // brain-dump task while a premiumPriority-stamped decompose child with zero unmet
  // dependencies sat unclaimed in the same directory.
  // Hub ordering (2026-09-09, Grimmethy: "The highest priority hub should always be worked
  // on next until it is either ready to merge or gets blocked"). A child of a LIVE
  // coordinating hub is grouped into the same priority band the `atomic` decompose-child
  // bump already occupies, and WITHIN that band children are ordered by their owning hub's
  // key (explicit hubPriority asc, then hub createdAt asc -- see hub-priority.js), not raw
  // mtime. Net effect: workers drain the highest-priority hub's runnable children before
  // touching any other hub; when that hub has nothing runnable left (all done, or the rest
  // blocked / dependsOn-unmet -- the loop below already skips those) work falls through to
  // the next hub on its own. `hubKeyCache` shares one read of each coordinating file
  // across the whole scan.
  const hubKeyCache = new Map();
  const featureSlugCache = new Map(); // hub id -> featureSlug or null (FF-1/1e)
  const criticalState = readCritical(pipelineDir);   // the critical slot, read once per pick (src/critical-state.js)
  const files = entries
    .filter((e) => e.isFile() && e.name.endsWith('.json'))
    .map((e) => {
      const full = path.join(adhocDir, e.name);
      const mtime = fs.statSync(full).mtimeMs;
      let parsed = null;
      try { parsed = JSON.parse(fs.readFileSync(full, 'utf8')); } catch { /* handled below via null parsed */ }
      // `atomic` file-decompose children keep the bump even if their hub record can't be
      // read this tick; a generic decompose child only counts while its hub is live --
      // orderCandidate folds both checks into isHubWork.
      const { isHubWork, hubKey } = parsed
        ? hubOrder.orderCandidate(pipelineDir, parsed, hubKeyCache)
        : { isHubWork: false, hubKey: { isHubChild: false } };
      const isPremium = !!(parsed && parsed.premiumPriority);
      // A premium task that keeps getting blocked rotates behind fresh premium work (premium-rotation.js).
      // Feature rank (FF-1/1d): looked up live, null when the task has no featureSlug or there is no usable map.
      return { full, mtime, parsed, isPremium, critical: isCritical(parsed, criticalState, { pipelineDir, cache: featureSlugCache }), demoted: isPremium && rotationDemoted(parsed), isHubWork, hubKey, featureRank: rankForTask(parsed, undefined, { pipelineDir, cache: featureSlugCache }) };
    })
    .sort((a, b) => {
      const byCritical = compareCritical(a.critical, b.critical);   // critical before premium, the same rule as pickClaimableTasks
      if (byCritical !== 0) return byCritical;
      // The same band rule as pickClaimableTasks (src/feature-rank.js compareFeatureBand): premium, then ranked by rank, then unranked. A ranked
      // task therefore goes before an unranked hub child. Inside a band the order below is the one of before.
      const byBand = compareFeatureBand({ premium: a.isPremium, rank: a.featureRank }, { premium: b.isPremium, rank: b.featureRank });
      if (byBand !== 0) return byBand;
      if (a.isPremium !== b.isPremium) return a.isPremium ? -1 : 1;
      if (a.demoted !== b.demoted) return a.demoted ? 1 : -1;
      if (a.isHubWork !== b.isHubWork) return a.isHubWork ? -1 : 1;
      if (a.isHubWork && b.isHubWork) {
        const byHub = hubOrder.compareKeys(a.hubKey, b.hubKey);
        if (byHub !== 0) return byHub;
      }
      return a.mtime - b.mtime;
    });

  let derivedHoldIndex = null; // built lazily, once per call, only when the derived directory is being scanned
  for (const f of files) {
    const parsed = f.parsed;
    if (!parsed) continue;

    if (typeof parsed.id !== 'string' || !parsed.id.trim()) continue;

    const id = parsed.id.trim();
    if (taskIdExistsInQueue(id)) continue;

    // dependsOn (see isDependencySatisfied's own comment for the full design): skip past
    // this candidate -- do NOT block the whole lane on it -- if any declared dependency
    // hasn't been merged yet. Oldest-first mtime ordering means a later, unblocked
    // candidate still gets picked up this same call instead of the lane sitting idle
    // behind one that genuinely can't proceed yet.
    if (Array.isArray(parsed.dependsOn) && parsed.dependsOn.length > 0) {
      const unmet = parsed.dependsOn.filter((depId) => !isDependencySatisfied(pipelineDir, depId));
      if (unmet.length > 0) continue;
    }
    // prerequisiteHubs (hub-prerequisites.js): the piece needs files only another open hub's unmerged branch has, so it waits for that hub's MERGE.
    if (unmetPrerequisiteHubs(pipelineDir, parsed).length > 0) continue;
    // softDependsOn (see isSoftDependencySatisfied's own comment): same skip-past
    // behavior, but satisfied once the dependency reaches queue/done/ -- no merge
    // required. A separate array from dependsOn so a coordinator can mix hard
    // (file-content) and soft (sequencing-only) edges on the same task.
    if (Array.isArray(parsed.softDependsOn) && parsed.softDependsOn.length > 0) {
      const unmet = parsed.softDependsOn.filter((depId) => !isSoftDependencySatisfied(pipelineDir, depId));
      if (unmet.length > 0) continue;
    }
    // Hub-aware draft sequencing (see hubHasUnmergedEarlierSibling's own header in
    // hub-priority.js for the full incident): a coarser safety net alongside dependsOn,
    // not a replacement for it -- catches the case a dependsOn edge either wasn't
    // declared for, or was satisfied by the stacked-branch exemption without the
    // sibling's code actually being visible where THIS candidate will draft/review.
    if (hubOrder.siblingHolds(pipelineDir, parsed)) {
      continue;
    }
    // A derived finding is HELD (skipped this call, never dropped) while another open code-changing task names the same file: it was raised about a
    // moving target (usually that very task's unmerged work) and is re-judged, by derived-premise-sweep.js, once that task ends. See derived-gate.js.
    if (dir === 'derived') {
      if (!derivedHoldIndex) derivedHoldIndex = derivedGate.openTaskIndex(pipelineDir);
      if (derivedGate.isHeld(parsed, derivedHoldIndex).held) continue;
    }

    // Spread the WHOLE file through, then force only the fields this source's contract
    // actually requires -- id/domain/source/title default -- rather than rebuilding a
    // fresh object from a hardcoded field list. That old shape (id/domain/source/title/
    // promptContext only) already burned this exact class of bug once: a 2026-07-25 fix
    // had to special-case preDrafted/implementResponse back in by hand after they were
    // found silently dropped (see the live incident that fix's own comment described).
    // The same bug, unnoticed until now, also drops `history` -- which matters here
    // specifically because api_task_resolve_clarification (python/dashboard/app.py) moves
    // an ALREADY-HELD task's real file (with its full held/resolved history) straight
    // into queue/adhoc/ expecting nextAdhocTask() to pick up that SAME task and continue
    // it, not originate a brand-new one. Confirmed live 2026-08-19: a task genuinely held
    // for clarification, then resolved, showed up down the pipeline with a history of
    // exactly one entry ("created"), with zero trace it had ever gone through
    // clarification at all -- every field on the resolved file except id/domain/source/
    // title/promptContext was silently discarded the moment this function claimed it.
    // domain/source/id still can't be trusted from the file (a hand-edited one could claim
    // anything) -- those three are force-overridden AFTER the spread specifically so
    // nothing in the file can win against this source's fixed contract, while everything
    // else (history, createdAt, preDrafted, implementResponse, planResponse, ...) now
    // passes through unconditionally instead of needing its own one-off carve-out.
    return {
      ...parsed,
      id,
      domain: 'adhoc',
      source: sourceOverride,
      title: parsed.title ?? `Adhoc task: ${id}`,
    };
  }

  return null;
}

function nextAdhocTask() {
  return nextAdhocLikeTask({ dir: 'adhoc', sourceOverride: 'manual' });
}

function nextDerivedTask() {
  return nextAdhocLikeTask({ dir: 'derived', sourceOverride: 'derived_task' });
}

// --- Source: research_task (Brain Dump #1 follow-up, 2026-08-17) -- notes brain_dump_sort
// classified as requiresResearch land here (queue/research/), same shape as queue/adhoc/
// but consumed by research-agentic-draft.js's WebSearch/WebFetch-backed agentic call
// instead of adhoc-agentic-draft.js's code-repo one -- see task-source-registry.js's
// registerTaskSource('research_task', ...) below.
function nextResearchTask() {
  const { pipelineDir } = getConfig();
  const researchDir = path.join(pipelineDir, 'queue', 'research');
  let entries;
  try {
    entries = fs.readdirSync(researchDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const files = entries
    .filter((e) => e.isFile() && e.name.endsWith('.json'))
    .map((e) => {
      const full = path.join(researchDir, e.name);
      return { full, mtime: fs.statSync(full).mtimeMs };
    })
    .sort((a, b) => a.mtime - b.mtime);

  for (const f of files) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(f.full, 'utf8'));
    } catch {
      continue;
    }
    if (!parsed || typeof parsed.id !== 'string' || !parsed.id.trim()) continue;
    const id = parsed.id.trim();
    if (taskIdExistsInQueue(id)) continue;

    // Only ever written by applyBrainDumpSort's requiresResearch branch, unlike
    // queue/adhoc/ (which has several producers -- CLI, dashboard, brain_dump_sort) --
    // trusted to already be shaped correctly, no need to reconstruct a fresh object from
    // a handful of known-safe fields the way nextAdhocTask() does.
    return {
      id,
      domain: 'research',
      source: 'research_task',
      title: parsed.title ?? `Research task: ${id}`,
      promptContext: parsed.promptContext,
    };
  }

  return null;
}

// --- Source: a project's own issue-tracker doc, entries flagged ready-for-agent (priority 20) --
//
// Only a hard body-length ceiling is auto-queued -- an oversized entry isn't narrow enough
// to hand an LLM unattended and still needs a human to split it.
const MAX_TROUBLE_LOG_TASK_CHARS = 4000;

function nextTroubleLogTask() {
  const { troubleLogPath, defaultDomain } = getConfig();
  const text = readIfExists(troubleLogPath);
  if (!text) return null;

  // Section boundaries: an entry starts at a "### " heading and ends at the next
  // "\n### " (next entry) or "\n## " (chapter heading), whichever comes first, or EOF.
  const sections = [];
  let pos = 0;
  while (pos < text.length) {
    const start = text.indexOf('### ', pos);
    if (start === -1) break;

    const nextH2 = text.indexOf('\n## ', start + 3);
    const nextH3 = text.indexOf('\n### ', start + 3);
    let end;
    if (nextH2 !== -1 && nextH3 !== -1) {
      end = Math.min(nextH2, nextH3);
    } else if (nextH2 !== -1) {
      end = nextH2;
    } else if (nextH3 !== -1) {
      end = nextH3;
    } else {
      end = -1; // no more boundaries — take to EOF
    }

    const sectionText = end === -1 ? text.slice(start) : text.slice(start, end);
    sections.push(sectionText);
    // Resume AT the terminating newline (end + 1 is the "#" of the next heading) so the
    // next indexOf('### ') can match it — advancing further silently drops every other entry.
    pos = end === -1 ? text.length : end + 1;
  }

  for (const section of sections) {
    const headingLine = section.split('\n')[0];
    if (!headingLine.includes('🤖')) continue; // not ready-for-agent

    // Heading shape: "### 🤖 T-059 · Some title"
    const idMatch = headingLine.match(/T-\d+/);
    if (!idMatch) continue;
    const ticketId = idMatch[0];

    if (section.length > MAX_TROUBLE_LOG_TASK_CHARS) continue;

    const taskId = 'trouble-log-' + ticketId.toLowerCase();
    if (taskIdExistsInQueue(taskId)) continue;

    const titleMatch = headingLine.match(/T-\d+\s*·\s*(.+)/);
    const titleText = (titleMatch ? titleMatch[1] : headingLine.replace(/^###\s*/, '')).replace(/🤖/g, '').trim();

    return {
      id: taskId,
      domain: defaultDomain,
      source: 'trouble_log',
      title: `${ticketId} · ${titleText}`,
      promptContext: {
        ticketId,
        title: titleText,
        body: section,
      },
    };
  }

  return null;
}

// --- Source: SecondBrain-style inbox, oldest unprocessed note (priority 40) -------------
function nextSecondBrainTask() {
  const { secondBrainDir } = getConfig();
  if (!secondBrainDir) return null;

  const inboxDir = path.join(secondBrainDir, 'Inbox');
  let entries;
  try {
    entries = fs.readdirSync(inboxDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const notes = entries
    .filter((e) => e.isFile() && e.name.endsWith('.md') && !e.name.startsWith('_'))
    .map((e) => {
      const full = path.join(inboxDir, e.name);
      return { name: e.name, full, mtime: fs.statSync(full).mtimeMs };
    })
    .filter((n) => !fs.existsSync(`${n.full}.done`))
    .sort((a, b) => a.mtime - b.mtime);

  if (notes.length === 0) return null;
  const note = notes[0];
  const id = `secondbrain-${note.name.replace(/\.md$/, '').replace(/[^a-z0-9-]+/gi, '-').toLowerCase()}`;
  if (taskIdExistsInQueue(id)) return null;

  return {
    id,
    domain: 'secondbrain',
    source: 'inbox',
    title: `SecondBrain inbox: ${note.name}`,
    promptContext: {
      notePath: note.full,
      noteContent: readIfExists(note.full),
    },
  };
}

// The architecture-candidates backlog reader (nextCandidateFulfillmentTask) and its
// file-content windowing/grounding helpers moved to src/sdk/candidate-fulfillment.js in
// ADR-0022 Stage D -- core's backlog_fulfillment and the agent-manager-hygiene plugin's
// arch_review / *_fix sources are all just consumers. Re-exported below for back-compat.

// arch_discovery / arch_review / arch_import / arch_import_review moved to the
// agent-manager-hygiene plugin (2026-08-27). unused_export too. Wired via
// AGENT_MANAGER_REGISTER_PATH.

// --- Source: project_search — proposes external open-source leads for the active project
// (priority 85, between arch_discovery's 80 and unused_export's 90) ----------------------
//
// See ADR-0018 and docs/project-search-pipeline.md for the full design. Discovery-only:
// unlike arch_discovery -> arch_review, there is deliberately NO consumer source that
// promotes a finding into a fulfillment task -- a human decides what happens to a lead.
// Pure background/exploratory filler, no hard cadence throttle (matches every other
// source's fallback-chain behavior): it only fires once every higher-priority source has
// nothing to offer. A fresh task is generated each time it's this source's turn -- there is
// no time-based dedup by design (see the grill session this was designed in); dedup against
// already-known leads happens via the INDEX.md content embedded below, read by the local model
// itself when proposing queries and synthesizing findings.
function nextProjectSearchTask() {
  // Real GitHub/HuggingFace search happens later, in local-draft.js's harness-fetch step
  // (project-search-fetch.js) -- but that's AFTER a plan+implement pass has already been
  // spent drafting this task. Checking connectivity here, before the task is even
  // generated, is what actually stops the "ton of blocked repo search jobs" (offline
  // 2026-08-15): no point queuing work that's guaranteed to fail its one real dependency.
  if (!isOnline()) return null;

  const { repoRoot, projectSearchIndexPath, defaultDomain } = getConfig();
  const projectTag = path.basename(repoRoot);

  const contextDoc = readIfExists(path.join(repoRoot, 'CONTEXT.md'));
  const claudeDoc = readIfExists(path.join(repoRoot, 'CLAUDE.md'));
  const projectDocs = [contextDoc, claudeDoc].filter(Boolean).join('\n\n---\n\n');
  if (!projectDocs) return null; // nothing to reason about this project's needs from -- skip rather than search blind

  const indexText = readIfExists(projectSearchIndexPath) || '';
  const knownUrls = [...indexText.matchAll(/https?:\/\/\S+/g)].map((m) => m[0].replace(/[)\]]+$/, ''));

  const id = `project-search-${slugifyForId(projectTag)}-${Date.now()}`;
  if (taskIdExistsInQueue(id)) return null;

  return {
    id,
    domain: 'project_search',
    source: 'project_search',
    title: `Search for open-source leads relevant to ${projectTag}`,
    promptContext: {
      projectTag,
      projectDocs,
      knownUrls,
    },
  };
}

// --- Source: deep_dive — dissects Strong-rated project_search leads into action items
// (priority 82, between arch_discovery's 80 and project_search's 85) --------------------
//
// See ADR-0019 and docs/deep-dive-pipeline.md for the full design. Deliberately placed
// BEFORE project_search (its own generator): draining the backlog of un-dissected Strong
// leads takes priority over finding more of them.
//
// Was 60000 (~15K tokens) -- confirmed live 2026-07-21 this was nearly double
// local-client.js's num_ctx=8192 default, which deep_dive's plan/implement calls never
// override. A community anywhere near the old ceiling had literally no room left in the
// context window for a response, regardless of thinking mode -- the no-think retry
// fallback (local-worker.ps1) helps the THINKING-budget-exhaustion failure mode, but
// can't rescue a prompt that overflows num_ctx outright before any output is generated.
// 24000 chars (~6K tokens) leaves headroom for the prompt template/instructions plus
// num_predict=1400's response reservation within the 8192 budget.
const DEEP_DIVE_CONTEXT_BUDGET_CHARS = 24000;

// HUB0019: hard cap on how many files ONE deep_dive task may embed. The char budget above
// bounds total size, but a single community can still pack in dozens of small files, which
// dilutes the model's attention (and its item output) across too many of them. Files beyond
// the cap ride in on successive ticks as sibling tasks (highest-degree first) -- see the
// slice logic in nextDeepDiveTask below.
const DEEP_DIVE_MAX_FILES_PER_TASK = 12;

// Cross-references INDEX.md's table rows against its '## Notes' '### Name' subsections --
// only a Strong-rated finding gets a subsection there (see apply-group-a.js's
// applyProjectSearchFindings), so a table row with a matching heading is Strong; one
// without is Weak. There is no per-row Strength column in the rendered table itself, so
// this cross-reference is the only way to recover which leads are Strong after the fact.
//
// Also extracts the "Relevant to" column (the 3rd cell after the name/url one; table shape
// is | Project | Source | Description | Relevant to | Status |) -- nextProjectSearchTask()
// writes this as "<projectTag> -- <reason>" (the local model fills in the reason, projectTag is
// exactly path.basename(repoRoot), same convention used everywhere else in this file), so
// the leading token before " -- " recovers which consumer project a lead was discovered
// FOR. Added 2026-07-27 after this field existed in the data but was silently discarded
// here, which is the root cause behind deep_dive/arch_import treating every lead as fair
// game for whichever project's pipeline happened to be running (see task-sources.js's
// writeTask() comment for the incident this traces back to).
function parseStrongLeadsFromIndex(indexText) {
  if (!indexText) return [];
  const notesIdx = indexText.indexOf('## Notes');
  const notesText = notesIdx === -1 ? '' : indexText.slice(notesIdx);
  const strongNames = new Set([...notesText.matchAll(/^### (.+)$/gm)].map((m) => m[1].trim()));

  const seen = new Set();
  const leads = [];
  for (const line of indexText.split('\n')) {
    const cellMatch = line.match(/^\|\s*\[([^\]]+)\]\(([^)]+)\)\s*\|(.*)$/);
    if (!cellMatch) continue;
    const [, rawName, rawUrl, restCells] = cellMatch;
    const name = rawName.trim();
    if (!strongNames.has(name) || seen.has(name)) continue;
    seen.add(name);
    // restCells is "Source | Description | Relevant to | Status |" -- Source, Description,
    // Relevant to, Status, trailing empty string from the closing pipe, in that order.
    const cells = restCells.split('|').map((c) => c.trim());
    const relevantToCell = cells[2] || '';
    const relevantTo = relevantToCell.split(/\s*--\s*/)[0].trim() || null;
    leads.push({ name, url: rawUrl.trim(), relevantTo });
  }
  return leads;
}

// Lazy onboarding for one newly-Strong lead: clone it (shallow -- only current history is
// needed for reading, not the project's own git log) and run graph_build.py against the
// clone with --no-model-naming (see ADR-0019: naming a community here is a free heuristic,
// never a spent local-model round-trip) and --target-dir so this repo's own graphify-out/
// graph.json is never touched. Both the clone and the graph-build are slow/blocking --
// deliberately done here, inline in the normal local-worker.ps1 tick, and NOT in
// queue-watchdog.ps1's tight poll loop (see docs/deep-dive-pipeline.md's "Clone management"
// section for why).
function onboardDeepDiveProject(lead, clonesDir) {
  const slug = slugifyForId(lead.name);
  const clonePath = path.join(clonesDir, slug);
  if (!fs.existsSync(clonePath)) {
    fs.mkdirSync(clonesDir, { recursive: true });
    execSync(`git clone --depth 1 "${lead.url}" "${clonePath}"`, { stdio: 'pipe' });
  }

  const graphOutPath = path.join(clonePath, '.deep-dive-graph.json');
  if (!fs.existsSync(graphOutPath)) {
    const buildGraphScript = path.join(__dirname, '..', 'python', 'graph_build.py');
    // Prefer this package's own .venv interpreter (same one launch.sh uses for the
    // dashboard: PACKAGE_ROOT/.venv/bin/python) -- that's where graph_build.py's actual
    // dependencies (networkx, per python/requirements.txt) are installed. Falls back to a
    // bare python3/python off PATH for a consumer without this exact venv layout. Two
    // stacked bugs found live 2026-08-14, both silent until now (local-worker.sh only
    // recently started keeping task-sources.js's stderr instead of discarding it to
    // /dev/null): (1) the original hardcoded 'python' is a Windows-ism -- most Linux
    // distros, this one included, only ever install a 'python3' binary, no 'python' alias,
    // so this failed with `/bin/sh: 1: python: not found` on every single attempt; (2) even
    // after fixing the binary name, the system-wide python3 doesn't have networkx installed
    // at all -- only this repo's own .venv does. Together, EVERY onboarding attempt for
    // EVERY real, well-grounded Strong lead that had accumulated (8 of them) failed, and
    // Scouted Repos stayed empty long after real Strong leads existed to onboard.
    const venvPython = process.platform === 'win32'
      ? path.join(__dirname, '..', '.venv', 'Scripts', 'python.exe')
      : path.join(__dirname, '..', '.venv', 'bin', 'python');
    const pythonBin = fs.existsSync(venvPython) ? venvPython : (process.platform === 'win32' ? 'python' : 'python3');
    execSync(`"${pythonBin}" "${buildGraphScript}" --target-dir "${clonePath}" --output "${graphOutPath}" --no-model-naming`, { stdio: 'pipe' });
  }

  const graphData = JSON.parse(readIfExists(graphOutPath) || '{"nodes":[],"links":[],"communities":[]}');
  return {
    slug,
    clonePath,
    communities: (graphData.communities || []).map((c) => ({ id: c.id, name: c.name, lastReviewedAt: null, actionItemCount: null })),
  };
}

// Retry cap for deep-dive onboarding. In-memory only: a process restart resets the counts.
// Without a cap, a lead whose clone always fails is re-attempted (git clone + graph_build.py)
// on every worker tick.
const DEEP_DIVE_MAX_ATTEMPTS = 3;
const deepDiveFailures = new Map(); // slug -> { count, lastError }

function isDeepDiveExhausted(slug) {
  const rec = deepDiveFailures.get(slug);
  return !!rec && rec.count >= DEEP_DIVE_MAX_ATTEMPTS;
}

function clearDeepDiveFailure(slug) {
  deepDiveFailures.delete(slug);
}

// Error type (404 / malformed URL vs. network) is not distinguished here: the error shapes
// are not verified, so every failure counts the same toward the cap.
function recordDeepDiveFailure(slug, lead, err) {
  const msg = err && err.message ? err.message : String(err);
  const rec = deepDiveFailures.get(slug) || { count: 0, lastError: '' };
  rec.count += 1;
  rec.lastError = msg;
  deepDiveFailures.set(slug, rec);
  console.error(`deep_dive: failed to onboard "${lead.name}" (attempt ${rec.count}/${DEEP_DIVE_MAX_ATTEMPTS}): ${msg}`);
  if (rec.count === DEEP_DIVE_MAX_ATTEMPTS) console.error(`deep_dive: giving up on "${lead.name}" until restart`);
}

function nextDeepDiveTask() {
  const { repoRoot, projectSearchIndexPath, deepDiveCoveragePath, deepDiveClonesDir } = getConfig();
  // Same convention nextProjectSearchTask() already uses to write the "Relevant to" column
  // in the first place -- matching it here is what makes the filter below meaningful.
  const projectTag = path.basename(repoRoot);

  let coverage;
  try {
    coverage = JSON.parse(readIfExists(deepDiveCoveragePath) || '{"projects":{}}');
  } catch {
    coverage = { projects: {} };
  }
  if (!coverage.projects) coverage.projects = {};

  // Scoping fix (2026-07-27, see writeTask()'s comment for the incident): only onboard a
  // lead that was actually discovered FOR this project. Without this, deep_dive treated
  // every Strong lead in the shared ledger as fair game for whichever project's pipeline
  // happened to be running.
  const strongLeads = parseStrongLeadsFromIndex(readIfExists(projectSearchIndexPath))
    .filter((lead) => lead.relevantTo === projectTag);
  // Onboarding (below) does a real `git clone` of the lead's URL -- same offline failure
  // mode as project_search's search calls, just via git instead of https directly. Only
  // guards the clone step, not the whole function: drafting from ALREADY-onboarded
  // communities (the candidates loop further down) is pure local filesystem work and
  // stays available offline.
  const onboardingOnline = strongLeads.some((lead) => !coverage.projects[slugifyForId(lead.name)]) ? isOnline() : true;
  let coverageChanged = false;
  for (const lead of strongLeads) {
    if (!onboardingOnline) break;
    const slug = slugifyForId(lead.name);
    if (coverage.projects[slug] || isDeepDiveExhausted(slug)) continue; // already onboarded, or failed DEEP_DIVE_MAX_ATTEMPTS times this process
    try {
      const onboarded = onboardDeepDiveProject(lead, deepDiveClonesDir);
      coverage.projects[slug] = {
        sourceUrl: lead.url,
        clonePath: onboarded.clonePath,
        clonedAt: new Date().toISOString(),
        communities: onboarded.communities,
        // Stamped at onboarding time so arch_import's own filter (nextArchImportTask) can
        // trace a promoted item back to which consumer project it was ever relevant to,
        // without needing to re-parse INDEX.md itself.
        relevantToProject: projectTag,
      };
      coverageChanged = true; clearDeepDiveFailure(slug);
    } catch (e) {
      // Clone/graph-build failures (bad URL, network, python not on PATH, etc.) must never
      // crash the worker loop -- log and skip this lead for this tick. Retried on later ticks
      // until DEEP_DIVE_MAX_ATTEMPTS (in-memory, resets on restart).
      recordDeepDiveFailure(slug, lead, e);
    }
  }
  const saveCoverage = () => {
    fs.mkdirSync(path.dirname(deepDiveCoveragePath), { recursive: true });
    fs.writeFileSync(deepDiveCoveragePath, JSON.stringify(coverage, null, 2));
  };
  if (coverageChanged) saveCoverage();

  // Flatten every tracked project's communities and pick the oldest/null lastReviewedAt
  // first -- same rule nextArchDiscoveryTask() uses, just flattened across multiple
  // projects instead of one repo (see docs/deep-dive-pipeline.md). Hotlisted projects
  // (dashboard's Scouted Repos checkbox, toggled via /api/deep-dive/projects/<slug>/hotlist)
  // win the tiebreak first, ahead of the normal oldest-first rule -- every remaining
  // community in a hotlisted project drafts before any community in a non-hotlisted one,
  // regardless of how long that other project has been waiting in rotation.
  //
  // Only this project's own onboarded entries are eligible (relevantToProject match) --
  // an entry with NO relevantToProject at all predates this fix (2026-07-27) and is
  // deliberately excluded rather than guessed at: it sat in the shared coverage file before
  // any project association was tracked, so there's no reliable way to know which project
  // it was really for. Known consequence, not chased further here: the real backlog of
  // already-onboarded external projects from before this fix will sit idle until manually
  // re-tagged (or re-discovered fresh by project_search under the new scoping) rather than
  // being silently guessed into whichever project happens to run next.
  const candidates = [];
  for (const [slug, proj] of Object.entries(coverage.projects)) {
    if (proj.relevantToProject !== projectTag) continue;
    for (const community of proj.communities || []) {
      candidates.push({ slug, proj, community, hotlist: !!proj.hotlist });
    }
  }
  candidates.sort((a, b) => {
    if (a.hotlist !== b.hotlist) return a.hotlist ? -1 : 1;
    const at = a.community.lastReviewedAt ? Date.parse(a.community.lastReviewedAt) : -Infinity;
    const bt = b.community.lastReviewedAt ? Date.parse(b.community.lastReviewedAt) : -Infinity;
    return at - bt;
  });

  // Per-tick graph cache (2026-10-22, generation-tick cost): every lane runs this function between tasks, and for a project with ~2,000 onboarded
  // communities the old code re-read and re-parsed the repo's .deep-dive-graph.json (up to 7 MB) once PER COMMUNITY, then read source files, before
  // finding out the community already had a task -- 71-77 s of idle GPU per tick (profile: 45 of 63 s in this function). The graph of one project is
  // now parsed once per call and its nodes are indexed by community, so each community costs a Map lookup. Same degree-by-file selection as before.
  const graphCache = new Map(); // clonePath -> { nodesByCommunity, degreeByNodeId, rankedByCommunity }
  const graphFor = (proj) => {
    let g = graphCache.get(proj.clonePath);
    if (g) return g;
    const graphPath = path.join(proj.clonePath, '.deep-dive-graph.json');
    const graphData = JSON.parse(readIfExists(graphPath) || '{"nodes":[],"links":[]}');
    const nodesByCommunity = new Map();
    for (const n of graphData.nodes || []) {
      const list = nodesByCommunity.get(n.community);
      if (list) list.push(n); else nodesByCommunity.set(n.community, [n]);
    }
    const degreeByNodeId = {};
    for (const link of graphData.links || []) {
      degreeByNodeId[link.source] = (degreeByNodeId[link.source] || 0) + 1;
      degreeByNodeId[link.target] = (degreeByNodeId[link.target] || 0) + 1;
    }
    g = { nodesByCommunity, degreeByNodeId, rankedByCommunity: new Map() };
    graphCache.set(proj.clonePath, g);
    return g;
  };

  // The degree-sorted [file, degree] list for one community, from the graph alone (no file is read); null when the community has no nodes at all in
  // the graph -- same skip rule as the old inline code.
  const rankedFilesFor = (proj, community) => {
    const g = graphFor(proj);
    if (g.rankedByCommunity.has(community.id)) return g.rankedByCommunity.get(community.id);
    const memberNodes = g.nodesByCommunity.get(community.id) || [];
    let ranked = null;
    if (memberNodes.length > 0) {
      const degreeByFile = {};
      for (const node of memberNodes) {
        if (!node.source_file) continue;
        degreeByFile[node.source_file] = (degreeByFile[node.source_file] || 0) + (g.degreeByNodeId[node.id] || 0);
      }
      ranked = Object.entries(degreeByFile).sort((a, b) => b[1] - a[1]);
    }
    g.rankedByCommunity.set(community.id, ranked);
    return ranked;
  };

  // Collect the budget-capped file list (contents read from disk) for a community's ranked files.
  // Same degree-by-file, budget-capped selection as nextArchDiscoveryTask() -- see
  // DEEP_DIVE_CONTEXT_BUDGET_CHARS's own comment for the reasoning; deep_dive reuses
  // the identical convention rather than inventing a second one.
  const collectFiles = (proj, rankedFiles) => {
    const files = [];
    let budgetUsed = 0;
    for (const [sourceFile, degree] of rankedFiles) {
      const content = readIfExists(path.join(proj.clonePath, sourceFile));
      if (content == null) continue;
      if (budgetUsed + content.length > DEEP_DIVE_CONTEXT_BUDGET_CHARS) break;
      files.push({ path: sourceFile, degree, content });
      budgetUsed += content.length;
    }
    return files;
  };

  // HUB0019: a community whose files exceed DEEP_DIVE_MAX_FILES_PER_TASK is emitted as a
  // SIBLING SEQUENCE of tasks across successive ticks instead of one oversized task. The
  // community's coverage entry carries a `consumedSlices` counter: each tick emits the
  // next chunk (highest-degree first) as its own task with a distinct `-s<N>` ID
  // (deep-dive-<slug>-<communityId>-s<N>, so taskIdExistsInQueue never collides), then
  // records the consumed slice so the next tick emits the next one. A community at or
  // under the cap keeps today's exact behavior: one task, the unsuffixed ID.
  for (const c of candidates) {
    const rankedFiles = rankedFilesFor(c.proj, c.community);
    if (rankedFiles === null) continue; // community has no graph nodes -- same skip as before
    // Exact cheap skip, decided BEFORE any source file is read. A community with at most DEEP_DIVE_MAX_FILES_PER_TASK ranked files can never need
    // more than one slice (files is a subset of rankedFiles), so below it always gets the unsliced id; with no slice counter to reset
    // (consumedSlices unset/0 -- a set counter takes the full path so its reset-and-save below still runs) a task already in the queue under that id means
    // the loop would `continue`. Anything else (a bigger community, a slice counter, no task yet) goes through the original logic unchanged.
    if (!c.community.consumedSlices && rankedFiles.length <= DEEP_DIVE_MAX_FILES_PER_TASK
        && taskIdExistsInQueue(`deep-dive-${c.slug}-${c.community.id}`)) continue;
    const files = collectFiles(c.proj, rankedFiles);

    const totalSlices = Math.max(1, Math.ceil(files.length / DEEP_DIVE_MAX_FILES_PER_TASK));
    let id;
    let taskFiles = files;
    if (totalSlices > 1) {
      const consumed = c.community.consumedSlices || 0;
      if (consumed >= totalSlices) continue; // every slice already emitted for this graph state
      taskFiles = files.slice(consumed * DEEP_DIVE_MAX_FILES_PER_TASK, (consumed + 1) * DEEP_DIVE_MAX_FILES_PER_TASK);
      id = `deep-dive-${c.slug}-${c.community.id}-s${consumed}`;
    } else {
      // Reset any stale slice counter left from when this community was once over the cap,
      // so a future regression past the cap starts fresh at s0 rather than mid-sequence.
      if (c.community.consumedSlices) {
        c.community.consumedSlices = 0;
        saveCoverage();
      }
      id = `deep-dive-${c.slug}-${c.community.id}`;
    }
    if (taskIdExistsInQueue(id)) continue; // this slice already has an in-flight or terminal task

    if (totalSlices > 1) {
      c.community.consumedSlices = (c.community.consumedSlices || 0) + 1;
      saveCoverage(); // persist the consumed-slice count so the NEXT tick emits the next slice
    }

    const lead = strongLeads.find((l) => slugifyForId(l.name) === c.slug);

    return {
      id,
      domain: 'deep_dive',
      source: 'deep_dive',
      title: `Deep dive: ${lead ? lead.name : c.slug} — ${c.community.name}`,
      promptContext: {
        projectSlug: c.slug,
        projectName: lead ? lead.name : c.slug,
        communityId: c.community.id,
        communityName: c.community.name,
        files: taskFiles,
      },
    };
  }
  return null; // every known community is fully consumed, or already has a queued task
}

// --- Source: brain_dump_sort -- classifies one freshly-captured Brain Dump entry
// (priority 42, right after secondbrain's 40) -----------------------------------------
//
// Entries are written by the dashboard's Brain Dump tab (POST /api/brain-dump/capture),
// not by this pipeline -- this source only ever reads brainDumpPath, never writes it
// (the actual classification write happens in apply-group-a.js's applyBrainDumpSort,
// AFTER review approval, same "nothing is committed until review passes" rule every
// other source here follows). domain and source are both 'brain_dump_sort' (matching
// project_search/deep_dive's own domain===source convention) so the dashboard's
// _ensure_task_domains helper (python/dashboard/app.py) can key task-domains.json by
// this one name unambiguously.
//
// Priority 41 is deliberately left open, immediately ahead of this source, for a future
// brain_dump_action consumer that promotes a sorted+actionable entry into a real
// fulfillment task -- same "the consumer outranks its own generator" ordering
// arch_review/arch_discovery and deep_dive/project_search already establish. Not built
// yet; scoped out of this change.
//
// Top-level secondBrainDir listing (names only, not content -- same reason arch_discovery
// only embeds the specific files a plan needs, not a whole repo) is embedded so the
// implement pass can reuse an existing folder ("Projects/", "Reference/", ...) instead of
// inventing a new one for every entry, which would defeat the point of a second brain.
// Best-effort: an unreadable/missing secondBrainDir just yields an empty list, never fatal.
function listSecondBrainTopLevel(secondBrainDir) {
  if (!secondBrainDir) return [];
  let entries;
  try {
    entries = fs.readdirSync(secondBrainDir, { withFileTypes: true });
  } catch {
    return [];
  }
  // De-dupe case-insensitively before this ever reaches the model: showing it both
  // "Projects/" and "projects/" as two separate "existing" options is exactly what let it
  // pick a different-case variant of a folder that already existed (confirmed live
  // 2026-08-16 -- the vault actually had both). If the vault somehow still has both
  // (should only happen transiently, e.g. mid-manual-cleanup), keep whichever has more
  // entries -- the more-populated one is the one actually in use -- and fall back to
  // alphabetical for a stable tie-break so this doesn't flip between ticks.
  const byLower = new Map();
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const key = e.name.toLowerCase();
    const count = e.isDirectory() ? (() => {
      try { return fs.readdirSync(path.join(secondBrainDir, e.name)).length; } catch { return 0; }
    })() : -1;
    const existing = byLower.get(key);
    if (!existing || count > existing.count || (count === existing.count && e.name < existing.name)) {
      byLower.set(key, { name: e.name, isDir: e.isDirectory(), count });
    }
  }
  return [...byLower.values()]
    .map((v) => (v.isDir ? `${v.name}/` : v.name))
    .sort();
}

// A flat, capped list of every existing note's basename (no extension), for the classifier
// to pick relatedNotes from (auto-wikilink on filing, 2026-09-03). Shallow-ish recursive
// walk, skips dot-dirs and the machine-written report/benchmark trees (noise, never a
// wikilink target). Best-effort: unreadable dir -> []. Capped for prompt size.
const EXISTING_NOTE_NAMES_CAP = 200;
const NOTE_WALK_SKIP = new Set(['Agent Manager Reports', 'AgentManagerReports', 'Model Benchmarks', 'ModelBenchmarks', 'StoryImages', 'node_modules']);
function listSecondBrainNoteNames(secondBrainDir) {
  if (!secondBrainDir) return [];
  const out = [];
  const walk = (abs, depth) => {
    if (out.length >= EXISTING_NOTE_NAMES_CAP || depth > 4) return;
    let entries;
    try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (out.length >= EXISTING_NOTE_NAMES_CAP) return;
      if (e.name.startsWith('.') || NOTE_WALK_SKIP.has(e.name)) continue;
      if (e.isDirectory()) walk(path.join(abs, e.name), depth + 1);
      else if (e.name.endsWith('.md')) out.push(e.name.replace(/\.md$/, ''));
    }
  };
  walk(secondBrainDir, 0);
  return out;
}

// Registered projects (projects.json, at the package root -- one level up from src/), used
// so brain_dump_sort can tell the local model which tracked codebases exist. Best-effort: a
// missing/corrupt registry just yields an empty list, same convention as
// listSecondBrainTopLevel above -- this is context for the model, not a hard dependency.
// AGENT_MANAGER_PROJECTS_REGISTRY_PATH override exists purely for this file's own tests
// -- same reasoning as apply-group-a.js's readProjectRegistry(): the real registry is a
// live file the actual running pipeline reads/writes concurrently, unsafe to swap out
// from under it for a test run.
function readProjectLabels() {
  const registryPath = process.env.AGENT_MANAGER_PROJECTS_REGISTRY_PATH || path.join(__dirname, '..', 'projects.json');
  try {
    const list = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    return Array.isArray(list) ? list.map((p) => p.label).filter(Boolean) : [];
  } catch {
    return [];
  }
}

// A brain-dump entry gets at most this many classification passes. Each recoverable
// apply-skip / review exhaustion bumps entry.sortAttempt; nextBrainDumpSortTask emits the
// task under a fresh id (…-aN) so a spent sort task sitting in queue/done/ under the old id
// no longer buries the entry forever (the {skipped}->done dead-end, confirmed live).
// Kept in sync with apply-group-a.js's own MAX_SORT_ATTEMPTS.
const MAX_SORT_ATTEMPTS = 3;

function brainDumpSortTaskId(entry, attempt = entry.sortAttempt || 0) {
  return attempt > 0 ? `brain-dump-sort-${entry.id}-a${attempt}` : `brain-dump-sort-${entry.id}`;
}

// The attempt number a still-captured entry should be sorted under next, or null when nothing may be generated for it right now.
// Starts at entry.sortAttempt and steps past every attempt whose id is held ONLY by a finished task: a sort task that finished
// (noop, filed, skipped as stale) and left the entry 'captured' has used up that attempt, whatever the counter says. Without this the
// entry was invisible forever behind its own spent id -- measured 2026-10-22: 17 agent-manager entries (11 whose apply was rejected
// before the rejection bumped sortAttempt, 5 edited after they were sorted: the dashboard edit resets status to 'captured' but not the
// id) while the rx580 lane logged "no eligible task found". A live, blocked or held task on an attempt id still blocks the entry
// (no duplicate), and the walk stops at MAX_SORT_ATTEMPTS so a task that finishes without result cannot loop. Pure reads; nothing is written.
function nextFreeSortAttempt(entry) {
  for (let n = entry.sortAttempt || 0; n < MAX_SORT_ATTEMPTS; n += 1) {
    const id = brainDumpSortTaskId(entry, n);
    if (!taskIdExistsInQueue(id)) return n;
    if (!taskIdHeldOnlyByFinishedTask(id)) return null;
  }
  return null;
}

function isBrainDumpEntrySortable(entry) {
  return !!entry && entry.status === 'captured' && !entry.suppressed && nextFreeSortAttempt(entry) !== null;
}

// At most this many entries are linked to existing work in one generator call (each check reads the queue: ~170 ms
// typical, ~3.4 s worst measured live), so one call stays bounded; the rest are reached on later ticks.
const MAX_EXISTING_WORK_LINKS_PER_CALL = 5;

// Re-reads brain-dump.json right before writing so an edit made since nextBrainDumpSortTask read it (a dashboard capture,
// the apply stage) is not lost, and only links an entry that is still 'captured'.
function linkBrainDumpEntriesToExistingWork(brainDumpPath, pipelineDir, links, by) {
  try {
    const fresh = JSON.parse(fs.readFileSync(brainDumpPath, 'utf8'));
    const list = Array.isArray(fresh.entries) ? fresh.entries : [];
    let changed = 0;
    for (const { entry, found } of links) {
      const cur = list.find((x) => x && x.id === entry.id);
      if (!cur || cur.status !== 'captured') continue;
      linkEntryToExistingWork(cur, found, by);
      changed += 1;
      logPipelineEvent(pipelineDir, 'brain-dump-existing-work', { entryId: cur.id, serial: cur.serial ?? null, taskId: found.taskId, state: found.state, how: found.how, by });
    }
    if (changed) writeBrainDumpAtomic(brainDumpPath, fresh);
  } catch (e) {
    console.error(`[task-sources] brain-dump existing-work link failed (best-effort): ${e.message}`);
  }
}

// Persists the attempt number a sort task is being emitted under when it is ahead of the stored counter (see nextFreeSortAttempt), so the
// apply-skip / review-exhaustion bump (sortAttempt + 1) moves on to the NEXT id instead of landing back on this task's own id. Re-reads the
// file right before writing (a concurrent dashboard edit is not lost), only touches a still-captured entry whose counter is behind, and
// uses the atomic writer. Best-effort: a failed write only means the bump may re-use this id, which the dedupe check still blocks.
function advanceBrainDumpSortAttempt(brainDumpPath, pipelineDir, entry, attempt) {
  try {
    const fresh = JSON.parse(fs.readFileSync(brainDumpPath, 'utf8'));
    const cur = (Array.isArray(fresh.entries) ? fresh.entries : []).find((x) => x && x.id === entry.id);
    if (!cur || cur.status !== 'captured' || (cur.sortAttempt || 0) >= attempt) return;
    const from = cur.sortAttempt || 0;
    cur.sortAttempt = attempt;
    writeBrainDumpAtomic(brainDumpPath, fresh);
    logPipelineEvent(pipelineDir, 'brain-dump-sort-attempt-advanced', { entryId: cur.id, serial: cur.serial ?? null, from, to: attempt, reason: 'earlier sort task(s) finished without sorting the entry' });
  } catch (e) {
    console.error(`[task-sources] brain-dump sortAttempt advance failed (best-effort): ${e.message}`);
  }
}

function nextBrainDumpSortTask() {
  const { brainDumpPath, secondBrainDir, pipelineDir } = getConfig();
  if (!brainDumpPath) return null;
  const raw = readIfExists(brainDumpPath);
  if (!raw) return null;

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  const entries = Array.isArray(data.entries) ? data.entries : [];
  // Was entries.find(...) + a single taskIdExistsInQueue check that returned null the
  // instant the OLDEST captured entry already had a task in queue -- if that oldest one
  // ever landed in blocked/ (3 failed attempts) or done/, this returned null forever,
  // silently starving every NEWER captured entry behind it even though none of them had
  // ever been attempted. Confirmed live 2026-07-26: 7 captured entries existed, the
  // oldest (bd-1784964943302) was blocked, and zero brain_dump_sort tasks had reached
  // pending/ at all -- the claim-order priority fix from earlier that same day had
  // nothing to act on, because generation itself had stopped dead. Same "skip an
  // in-queue one and keep looking" loop nextArchImportTask/nextUnusedExportTask already
  // use for their own oldest-first selection.
  // Owner-captured entries (no raisedBy) first, oldest first inside each group (2026-12-07: 21 owner notes waited behind 453 machine-filed
  // findings, and the owner's brain dumps 2890-2901 were sorted only after their sort tasks were set premium by hand).
  const eligible = entries.filter(isBrainDumpEntrySortable);
  eligible.sort((a, b) => (a.raisedBy ? 1 : 0) - (b.raisedBy ? 1 : 0));   // Array.prototype.sort is stable: file order is kept inside each group
  // Existing-work check (2026-10-18, see brain-dump-existing-work.js): an entry whose work is already a task -- queued,
  // done or archived -- is linked to that task instead of being sorted again (no classification spent). Bounded per call.
  let chosen = null;
  const links = [];
  for (const e of eligible) {
    const found = links.length < MAX_EXISTING_WORK_LINKS_PER_CALL ? findExistingWorkForEntry([pipelineDir], e) : null;
    if (!found) { chosen = e; break; }
    links.push({ entry: e, found });
  }
  if (links.length) linkBrainDumpEntriesToExistingWork(brainDumpPath, pipelineDir, links, 'generator');
  if (!chosen) return null;

  const attempt = nextFreeSortAttempt(chosen);
  if (attempt > (chosen.sortAttempt || 0)) advanceBrainDumpSortAttempt(brainDumpPath, pipelineDir, chosen, attempt);
  const taskId = brainDumpSortTaskId(chosen, attempt);

  return {
    id: taskId,
    domain: 'brain_dump_sort',
    source: 'brain_dump_sort',
    ...(chosen.raisedBy ? {} : { ownerCaptured: true }),   // ranked one place ahead of machine-filed sorts (src/rank-priority.js effectivePriority)
    title: `Sort brain dump entry: ${chosen.rawText.slice(0, 80)}`,
    promptContext: {
      brainDumpEntryId: chosen.id,
      rawText: chosen.rawText,
      existingStructure: listSecondBrainTopLevel(secondBrainDir),
      existingNoteNames: listSecondBrainNoteNames(secondBrainDir),
      projectLabels: readProjectLabels(),
      existingQueuedTitles: existingQueuedTaskTitles(pipelineDir),
      // If this package's own source directory is ALSO one of the tracked projects (this
      // deployment: agent-manager operating on itself), self-referential notes -- about
      // the brain-dump/pipeline/dashboard system itself -- are near-certainly a feature/
      // bug for THAT project specifically, not "no project applies." Confirmed live
      // 2026-08-16: a real note ("brain dump entries should track an interaction count")
      // was classified actionable:false, belongsToProject:null -- correctly recognized
      // as a real note per the self-referential guard already in the prompt, but that
      // guard only ever said "this is real, don't treat it as a placeholder," never
      // "and therefore it belongs to the project it's describing." Computed generically
      // (package dir name, not a hardcoded "agent-manager" string) so this still works
      // correctly for a consumer project with a different name; only passed through when
      // that label is actually registered/routable, never invented.
      selfProjectLabel: (() => {
        const candidate = path.basename(path.join(__dirname, '..'));
        return readProjectLabels().includes(candidate) ? candidate : null;
      })(),
    },
  };
}

// --- Source: path_prefetch_resolve -- LLM-assisted fallback for a held
// queue/needs-clarification/ task path-prefetch.js's deterministic keyword match
// couldn't resolve on its own (context-aware-file-path-prefetch-job.md, hybrid design
// 2026-08-16: pure keyword matching doesn't hold up as a codebase grows or contributors
// don't know it well -- vague descriptions, vocabulary drift between what someone calls
// a feature and what the code calls it, accidental substring collisions in a large repo.
// This is the smart fallback for exactly the cases the fast deterministic pass gives up
// on, not a replacement for it -- see apply-group-a.js's applyBrainDumpSort, which still
// tries the free/instant keyword match FIRST and only ever lands a task in
// queue/needs-clarification/ when that fails.
//
// Deliberately does NOT auto-resolve the held task -- see prompts.js's
// pathPrefetchResolveImplementPrompt and apply-group-a.js's applyPathPrefetchResolve:
// this only ever writes a SUGGESTION (path(s) + rationale) back onto the held task for a
// human to accept or override in the dashboard's clarification picker, same fail-safe
// property the deterministic pass already has (never silently prefetch the wrong file).
// -----------------------------------------------------------------------------------------
// 14 days -- long enough that a genuinely-static idea (e.g. an exploratory "investigate
// X" note with no real anchor to any file) doesn't get re-spent on every tick forever,
// short enough that real codebase growth has a realistic chance to produce a new match
// within a few cycles, not months.
const PERIODIC_REATTEMPT_INTERVAL_MS = 14 * 24 * 60 * 60 * 1000;

// Held-task queue scan: the .json files in queue/needs-clarification/, oldest-first
// (mtime) -- same convention nextAdhocTask() already uses for its own queue/adhoc/ scan;
// readdirSync's own order is unspecified, and a held task deserves the same FIFO
// treatment as everything else this pipeline processes, not whatever arbitrary order the
// filesystem happens to return. Returns null (not []) when the directory itself is
// unreadable/absent -- the caller reads that as "no held tasks at all, nothing to do".
// Which automatic retry tier (if any) a held task is currently eligible for. Returns null
// to mean "skip this held task this tick"; otherwise { isHighReasoningRetry,
// isPeriodicReattempt } -- both false being an ordinary first / low-reasoning attempt.
//
// Does NOT gate on `needsClarification.suggested` -- a non-confident (or
// confident-but-empty-paths) suggestion still sets `suggested`, and that's exactly the
// case this retry targets (a CONFIDENT non-empty suggestion already auto-resolved the
// task straight into queue/adhoc/ in applyPathPrefetchResolve(), removing it from this
// directory entirely, so it can never reach this loop at all). Eligibility is driven
// entirely by the two attempted-flags instead. Confirmed live 2026-08-17: an earlier
// version of this gate skipped on bare `suggested` truthiness, which silently skipped
// every one of the 22 real stuck held tasks in this project's own
// queue/needs-clarification/ (all of which already carry a non-confident `suggested` from
// their first attempt) -- nextPathPrefetchResolveTask() returned null for all of them
// instead of offering the intended retry.
// Brain Dump #77: two automatic attempts per held task, not one -- a low-reasoning
// (local model) attempt first, same as always, then ONE automatic high-reasoning (Claude)
// retry if that first attempt didn't land a confident suggestion. Only once both flags
// are set does this fall back to requiring a human (Discuss, which resets both -- see
// app.py's discuss-end handler).
// Brain Dump (2026-08-18, "build a system" for needs-clarification): a THIRD tier beyond
// the two automatic attempts above -- once both are spent, periodically retry the same
// safe, human-gated suggestion step anyway, on an interval, rather than requiring a human
// to remember to open Discuss forever. The codebase keeps growing; a keyword with no
// match today may have a real one in a few weeks, and this is the exact same
// non-auto-applying suggest-only step every other tier already uses -- this only changes
// HOW OFTEN a person has to notice and act, never what happens automatically. Re-fires
// every PERIODIC_REATTEMPT_INTERVAL_MS indefinitely (not a third one-shot) so an old held
// task can't just age out of ever being retried.
function classifyReattemptTier(needsClarification, createdAt) {
  if (!needsClarification.suggestionAttempted) {
    return { isHighReasoningRetry: false, isPeriodicReattempt: false };
  }
  if (!needsClarification.highReasoningAttempted) {
    return { isHighReasoningRetry: true, isPeriodicReattempt: false };
  }
  const anchorAt = needsClarification.lastPeriodicReattemptAt || createdAt;
  const anchorMs = anchorAt ? Date.parse(anchorAt) : NaN;
  // No anchor at all (missing/unparseable createdAt) is treated as "not due yet", not
  // "due now" -- conservative on purpose, same direction every other unknown gets treated
  // in this pipeline (an unknown budget/staleness signal is never silently read as "safe
  // to proceed"). Every real held task has a real createdAt in practice; this only
  // matters for the theoretical case where it doesn't.
  if (Number.isNaN(anchorMs) || Date.now() - anchorMs < PERIODIC_REATTEMPT_INTERVAL_MS) return null;
  return { isHighReasoningRetry: false, isPeriodicReattempt: true };
}

// The resolve task's own id (and the pieces that feed it). Suffixed with the attempt
// number, not just heldId alone -- taskIdExistsInQueue() checks queue/done/ too, so a
// bare `path-prefetch-resolve-${heldId}` id would collide with the FIRST attempt's
// now-done/ file forever, permanently blocking a legitimate second attempt after Discuss
// resets suggestionAttempted to false. Confirmed live 2026-08-16: two held tasks came
// back from Discuss with suggestionAttempted:false as designed, but this loop still
// silently skipped both of them every tick because their first attempt's id already
// existed in done/. app.py's discuss-end handler bumps needsClarification.attempt
// alongside the reset; default to 1 for a held task that predates this field
// (first-ever attempt).
// The high-reasoning retry and periodic reattempts each get their own distinct id suffix,
// independent of `attempt` (which only tracks human/Discuss-driven retries) -- so none of
// the three ever collides with either other's id in queue/done/. The periodic round
// number comes from the held task itself (bumped by applyPathPrefetchResolve on each
// periodic run), so every cycle gets a fresh id.
// Self-heal a deadlock confirmed live 2026-08-17: a resolve task that gets rejected by
// REVIEW never reaches applyPathPrefetchResolve() at all, so the held task's own
// suggestionAttempted/highReasoningAttempted flag never gets stamped -- but if
// review-rejection retries (reject-retry-check.js's own generic 2-attempt cap, unrelated
// to this tier system) are exhausted first, the resolveId now permanently "exists" in
// queue/blocked/, so this loop refuses to ever regenerate it, while the held task's own
// flags still say "eligible", forever. Two real held tasks hit this exact deadlock (both
// attempt1-highreasoning resolve tasks exhausted at review), silently starving
// worker-reasoning of the only work it had left. If the existing resolveId reached a
// TERMINAL state (blocked/ or done/) without ever calling applyPathPrefetchResolve(),
// stamp the flag here instead of leaving it to that function alone, so this held task
// stops being offered (matches the "spent" outcome review-rejection-exhaustion already
// represents) and a human can pick it up via Discuss like any other exhausted case.
// The candidate file universe the LLM fallback reasons over -- the exact same real files
// path-prefetch.js's own deterministic pass already searched, not a separate signal that
// could disagree with what "matched" would even mean. Uses getConfig().graphPath
// (config.js's resolveGraphPath()) rather than re-deriving the old hardcoded
// graphify-out/graph.json default here -- confirmed live 2026-08-16: this function had
// its OWN independent copy of that stale default, so it never actually benefited from the
// resolveGraphPath() fix even after that fix shipped, and silently returned null (graph
// "not found") for every real held task.
function loadGraphFileList(graphPath) {
  try {
    const graph = JSON.parse(readIfExists(graphPath) || '{}');
    return [...new Set((graph.nodes || []).map((n) => n.source_file).filter(Boolean))];
  } catch {
    return [];
  }
}

// Hybrid path-prefetch fallback: offers the oldest still-unresolved held task in
// queue/needs-clarification/ a safe, suggest-only path-resolution retry. A short
// orchestrator over five single-purpose helpers -- FIFO scan, retry-tier classification,
// resolve-id derivation, deadlock self-heal, and task construction (see each above).
function nextPathPrefetchResolveTask() {
  const { pipelineDir, graphPath } = getConfig();
  const heldDir = path.join(pipelineDir, 'queue', 'needs-clarification');

  const files = listHeldTasksFifo(heldDir);
  if (files === null) return null; // no held tasks at all -- nothing to do

  for (const fileName of files) {
    let held;
    try {
      held = JSON.parse(fs.readFileSync(path.join(heldDir, fileName), 'utf8'));
    } catch {
      continue; // unreadable/mid-write -- skip this tick, same non-fatal-skip convention as everywhere else in this file
    }
    if (!held || !held.needsClarification) continue;

    const tier = classifyReattemptTier(held.needsClarification, held.createdAt);
    if (tier === null) continue; // both automatic tiers spent, periodic interval not yet elapsed
    const { isHighReasoningRetry, isPeriodicReattempt } = tier;

    const { heldId, periodicRound, resolveId } = deriveResolveIdentity(held, fileName, tier);

    if (taskIdExistsInQueue(resolveId)) {
      selfHealResolveDeadlock({
        pipelineDir, heldDir, fileName, held, resolveId,
        isHighReasoningRetry, isPeriodicReattempt, periodicRound,
      });
      continue;
    }

    const fileList = loadGraphFileList(graphPath);
    if (fileList.length === 0) continue; // greenfield project -- nothing for the LLM to match against either; leave held as-is

    return buildResolveTask({
      resolveId, held, heldId,
      isHighReasoningRetry, isPeriodicReattempt, periodicRound, fileList,
    });
  }
  return null;
}

// Per-source priority override (Job List tab, AGENT_MANAGER_TASK_PRIORITIES via
// config.js's taskPriorityOverrides) -- falls back to `def` when a source has no
// override. Every registerTaskSource() call below runs at module load time, so this
// calls getConfig() there too -- but unlike every other getConfig() call in this file
// (all inside functions, called only once a task is actually being processed), this one
// fires the moment task-sources.js is REQUIRED at all. getConfig() throws when
// AGENT_MANAGER_REPO_ROOT isn't set, which broke prompts.test.js (imports prompts.js ->
// task-sources.js with no env var set, same as several other test/tooling entry points
// that only ever wanted the module's exports, not a live pipeline). Falling back to `def`
// on that throw keeps this a nice-to-have override, not a new hard requirement to even
// import this file.
// apply: applyAdhocDiff -- registered HERE, not via prompts.js's later updateTaskSource
// call, same reasoning unused_export's own apply:applyVerdictOnly already established:
// apply-task.js requires task-sources.js directly but never requires prompts.js at all,
// so a custom apply attached only in prompts.js's updateTaskSource('adhoc', {...}) is
// invisible to apply-task.js's own process -- confirmed live 2026-08-17 testing this
// exact feature: drafting/review worked (both go through prompts.js), but apply fell
// through to the generic Group B JSON-diff path and failed parsing a real unified diff
// as JSON, every time, until this was moved here.
// reasoningTier: 'high' -- feeds local-worker.sh's worker-lane claim filter (via
// model-provider.js's reasoningTierFor()) so worker-reasoning* claims adhoc tasks, matching
// what local-draft.js's own resolveSourceName()==='adhoc' branch already hardcodes
// regardless of this registration -- kept here so the two can't drift apart (Brain Dump
// #77's generalized tier filter, replacing the earlier adhoc-hardcoded bash check).
// Review-gate guidance for these sources, read by review-task.js's buildVerdictPrompt off
// the registry (source.reviewGuidance / source.reviewCompletenessQuestion) instead of an
// if (task.source === ...) chain there -- ADR-0022: the source that defines the work also
// defines how its draft is judged. A plain string, or a (task) => string for guidance that
// depends on a task field. arch_discovery / arch_import set theirs in the hygiene plugin.
const ADHOC_BLIND_PLAN_GUIDANCE = 'The PLAN section above was drafted BLIND, by an earlier and separate pass, before any real investigation happened -- true for EVERY adhoc task here, regardless of how it ultimately resolved (implemented, decomposed, or otherwise). It is exploratory scratch work, not the deliverable, and may itself be rough, incomplete, wrong, or even contain broken/truncated example code. NEVER reject over a problem in the PLAN itself (a syntax error in an illustrative snippet there, a design the real work ends up doing differently, a file or approach it guessed at that turned out wrong) -- judge ONLY the actual IMPLEMENT draft below, produced after real investigation.';
const ADHOC_GROUNDED_PLAN_GUIDANCE = 'The PLAN section above was drafted with PARTIAL file access -- a deterministic grep plus the specific files the task names -- before the full agentic implementation. You MAY weigh whether the PLAN tracked the task\'s stated requirements, but still judge PRIMARILY the IMPLEMENT draft below (produced after real investigation), and NEVER reject solely over rough or broken illustrative code in the PLAN.';
const ADHOC_DIFF_GROUNDED_GUIDANCE = "This is an adhoc task: the IMPLEMENT draft comes from a real agentic pass that ran Read/Grep/Glob/Bash against the actual repo and produced the real `git diff` shown (see the DIFF section of the implement draft). Grounded investigation is frequently more accurate than the blind plan that preceded it -- do NOT reject the implement draft merely because it touches different files, a different number of files, or a narrower/broader scope than the plan named; that is the expected, normal outcome of the plan being wrong about something the real investigation then corrected, not a sign of an over-broad or off-task draft. Judge the diff against the TASK's actual request and the real repo state (fact-check/grounding above), not against the plan's stated scope. Reject only if the diff itself is wrong given the real repo state, contradicts the task's actual ask, or the draft's own RESOLUTION/summary text is inconsistent with what the diff actually does.";
const ADHOC_DECOMPOSE_GUIDANCE = 'This is an adhoc task the drafter chose to DECOMPOSE rather than implement directly: it judged the task too large/broad to implement confidently in one pass and produced a structured array of smaller sub-tasks instead of a diff -- there is deliberately no code or diff here, and that is NOT a reason to reject. The IMPLEMENT draft below shows those sub-tasks as a NUMBERED LIST (each piece: its title, then its text) rendered by the pipeline from the structured array that will be filed; the line STRUCTURED SUB-TASKS ON THE RECORD after it says whether that array is valid and how many pieces it holds. A numbered list is the EXPECTED shape here: never reject because the draft is a list or prose rather than JSON. Judge ONLY the actual DECOMPOSITION in the IMPLEMENT draft below. COVERAGE IS THE MAIN TEST: take the ORIGINAL REQUEST shown above and enumerate every concrete deliverable it names -- each endpoint, function, config knob, file, UI element, behavior. For EACH one, point at the specific sub-task that delivers it. If even one named deliverable is not covered by any sub-task, REJECT -- a decompose that keeps the peripheral pieces (a data file, a test) but drops the core change (the endpoint/function the task is actually about) is the single most common failure of this path and must not be approved. Then: is each sub-task concrete and independently implementable on its own (not still vague, not itself obviously too large)? Does each numbered piece have a real title and self-contained text? Reject if a deliverable was dropped, a sub-task is too vague/large to actually help, or the STRUCTURED SUB-TASKS line says the record holds no valid array -- never because of something in the PLAN, never because the pieces are shown as a numbered list, and never merely because no code was written. NOTE: if the draft summary says an earlier pass already implemented part of the work, that partial work is NOT carried forward -- the sub-tasks must still cover it.';
const ADHOC_DECOMPOSE_COMPLETENESS_QUESTION = 'Enumerate every concrete deliverable in the ORIGINAL REQUEST -- for each, which sub-task delivers it? Is any named deliverable (especially the core change the task is about, not just peripheral files/tests) left uncovered?';
const ADHOC_NO_CHANGES_GUIDANCE = "This is an adhoc task the drafter resolved as no-changes-needed: it claims the request is ALREADY implemented and proposes no diff. Your job is a COVERAGE check, not a code review. Take the TASK's actual request and list every concrete thing it names -- each UI element, endpoint, data field, file, and observable behavior (e.g. \"tag images NSFW\", \"the NSFW checkbox\", \"hide tagged images\"). For EACH one, confirm it is actually present in the CURRENT code shown above -- \"LIVE current repo content\", the \"REQUEST OBJECTS -- current repo state\" grep block, and the draft's own \"Already covered:\" citations. REJECT if: the draft has no \"Already covered:\" block, or it is missing a line for something the request names, or a cited file:symbol does not actually do what the request asks, or the citation only covers a SUBSET / an EARLIER version / a RELATED-BUT-DIFFERENT surface (a same-named feature acting on a different object -- e.g. an \"NSFW toggle\" that gates prompt DATA when the request is about gallery IMAGES). A base feature existing is NOT the same as the requested EXTENSION existing. Approve only if every named object is genuinely, currently covered.";
const ADHOC_NO_CHANGES_COMPLETENESS_QUESTION = 'Does the current code (LIVE content + the REQUEST OBJECTS grep block + the draft’s "Already covered:" citations) actually implement EVERY concrete object/endpoint/field/behavior the task names -- or does it only cover a subset, an earlier version, or a related-but-different surface?';
// brain_dump_sort no longer uses an LLM review (2026-09-03) -- the majority vote was
// rejecting valid classifications on folder/filename nitpicks its own guidance forbade
// (8 permanently-blocked tasks, one reject literally quoting the guidance back). It now
// uses deterministicReview (see the registration below + review-task.js): parse the JSON,
// run validateSecondBrainPath, check belongsToProject is a real tracked label. That is the
// whole gate. brainDumpSortReviewValidate wraps reviewBrainDumpSort with the live label list.
function brainDumpSortReviewValidate(task, { secondBrainDir } = {}) {
  return require('./brain-dump-sort-classify.js').reviewBrainDumpSort(task, {
    secondBrainDir,
    trackedProjectLabels: readProjectLabels(),
  });
}
const DEEP_DIVE_REVIEW_GUIDANCE = 'This is a deep-dive task: reject an item only if it references a file, function, or behavior NOT present in the given community file content above, or if its Rating/Rationale plainly contradicts what the given files actually show. Do NOT reject an item merely because it is rated Ignore -- an honest "considered and does not apply, here is why" is exactly as valid an outcome as a Use or Adapt rating, same as an architecture-discovery task finding zero real issues.';
const PROJECT_SEARCH_REVIEW_GUIDANCE = 'This is a project-search task: the drafter was told it is correct to report zero findings when none of the real, harness-fetched GitHub/HuggingFace search results were genuinely useful -- do not reject a draft merely for reporting no findings. Only reject an empty result if the draft invents a project/URL not present in the actual search results given to it, or if the search results plainly did contain something usable that the draft ignored.';
const STALENESS_AUDIT_REVIEW_GUIDANCE = 'This is a staleness-audit task: the implement draft is DELIBERATELY an advisory prose report, not code or a diff -- there is nothing to implement here, the whole point is a grounded opinion on whether an old flagged task is still worth chasing. Hedged, uncertain language ("inconclusive," "cannot confirm," "needs further investigation") is the EXPECTED and CORRECT way to report a genuinely inconclusive finding -- do NOT reject it under the generic hedging rule above; that rule exists for tasks asking for real content the model is dodging, not for a task whose deliverable IS a calibrated judgment call. IMPORTANT: a RECOMMENDATION: archive verdict now has a REAL, AUTOMATIC effect once you approve this report -- it stamps a `stalenessFlag` (disposition `retire`) on the original flagged task and leaves the file in place; a human must then click Archive (to retire) or Keep (to dismiss) on the dashboard. The audit does NOT move or delete anything on its own. If it recommends "archive," it must EARN it, not assert it: either it names a specific commit that implemented the original request (a real hash the fact-check above confirms), OR it shows the current code covers EVERY concrete thing the original task names (each named UI element / endpoint / data field / behavior, with a real file:symbol). REJECT an "archive" that rests on loosely-related code, a same-named feature acting on a different object, or the bare fact that the pipeline could not build the task (fabrication-repeat / retries-exhausted are "stuck," not "resolved") -- reject it the same as you would a fabricated code change. "worth a fresh investigation" carries no such risk (it takes no action at all), so hold it to the normal calibrated-judgment bar only. Reject only if: it lacks an explicit RECOMMENDATION line, it contradicts the real harness search results shown above (claims a match was found when harnessHits is empty, or vice versa), it fabricates a claim about the original flagged task not present in the evidence text it was given, or it recommends "archive" without a verifiable cited commit or a full per-object coverage match in the real evidence above.';
const STALENESS_AUDIT_COMPLETENESS_QUESTION = 'Does it contain a genuine three-part analysis (does the concern still hold, was the original fabrication finding genuine, and an explicit RECOMMENDATION), grounded in the real harness search results shown above rather than invented?';

const PIPELINE_FORENSICS_REVIEW_GUIDANCE = 'This is a pipeline_forensics task: the implement draft is DELIBERATELY an advisory prose report -- a RANKED root-cause analysis of why a class of pipeline tasks keeps failing -- not code or a diff. There is nothing to implement here. Judge it on: (1) does it rank concrete causes and, for each, state a real COUNTERFACTUAL ("if this alone were fixed, the failing case WOULD / WOULD NOT have shipped, because ...")? (2) does it actually CONTRAST the failing tasks with the named winner tasks in the evidence, rather than analysing the failures in isolation? (3) is every cited file a real src/ path from the harness hits or the tier->file map in the evidence -- not an invented module name? (4) is the RECOMMENDED FOLLOW-UP FIX a change to THIS PIPELINE, scoped and with an acceptance check, not a re-attempt of the failed task or a hand-built version of the feature it was trying to build? "NO CLEAR ROOT CAUSE" is a valid, correct outcome when the evidence genuinely does not support one -- do NOT reject it under the hedging rule. Likewise, when the evidence shows ZERO winner tasks available to contrast against, a CONTRAST section that plainly says so (e.g. "0 contrast winner task(s) -- there are no successful sibling tasks to contrast against") is a valid, correct terminal outcome (the CORRECT, REQUIRED behavior), not a violation of requirement (2) -- do not reject a draft for failing to contrast against winners that do not exist in the evidence it was given; only reject a contrast section that fabricates a divergence the evidence cannot support. Reject only if: it invents a file/symbol not in the evidence, it contradicts the evidence (claims a tier did something the draftAttempts/worklog show it did not), it proposes hand-building the failed feature instead of fixing the pipeline, or it asserts a root cause with no counterfactual and no contrast when winner tasks WERE actually available in the evidence.';
const PIPELINE_FORENSICS_COMPLETENESS_QUESTION = 'Does it contain a ranked ROOT CAUSE list with a counterfactual per cause, an explicit CONTRAST with the successful sibling tasks, and a RECOMMENDED FOLLOW-UP FIX (or a justified NO CLEAR ROOT CAUSE) -- all grounded in the real evidence and citing real src/ files?';
// 2026-09-12 (screaminggoatclubmt, from the single biggest identifiable sub-pattern in a
// 31-task pipeline_debrief blocked cluster): the drafting prompt (pipelineDebriefPlanPrompt/
// buildImplementPrompt in prompts.js) explicitly tells the model "If AVAILABLE FILES is
// empty or none fit, omit the Files: line and recommend in prose. A recommendation naming
// no file is far better than one naming a wrong one" -- but this review guidance's own
// reject list never carried the same exception, so the reviewer rejected drafts for
// correctly doing exactly what the drafting prompt told them to do. Confirmed live against
// 5+ real blocked instances whose promptContext.availableFiles was genuinely empty and
// whose draft said so verbatim ("AVAILABLE FILES is empty, so no path may be cited",
// "(None applicable from AVAILABLE FILES; recommend in prose)") yet still got rejected
// under "NOW WHAT is vague/unbounded with no real file cited." Fix mirrors the drafting
// prompt's own escape hatch back into the review side, rather than tightening the
// drafting prompt (which was already correct) or loosening it further (which would let a
// draft with REAL available files skip citing one).
const PIPELINE_DEBRIEF_REVIEW_GUIDANCE = 'This is a pipeline_debrief task: the implement draft is DELIBERATELY an advisory prose report -- a DETERMINISM AUDIT (WHAT / SO WHAT / NOW WHAT) over a WINDOW of pipeline tasks that already SHIPPED, finding model calls spent deciding something a deterministic check/transform/lookup/existing-gate could have decided -- not code or a diff. There is nothing to implement here. Judge it on: (1) does WHAT give a per-task/cluster model-call profile grounded in the evidence (real stages, call counts, attempt counts -- not invented)? (2) does SO WHAT flag SPECIFIC model calls as mechanically decidable, each with a cited task id + history stage + model_calls row, rather than a generic platitude? (3) does the ALREADY-DETERMINISTIC CHECK actually check the AVAILABLE FILES content for an existing gate/normalizer before proposing one -- classifying each as not-wired-here / stale / genuinely absent -- rather than skip it? (4) is NOW WHAT at most 2-3 concrete, bounded items, each naming a stage + an exact deterministic mechanism + rough calls-saved, citing a real src/ file from AVAILABLE FILES when one genuinely fits (not an invented module name, not a wish list)? If AVAILABLE FILES was empty, or none of the listed files actually fit the recommendation, omitting the Files: line and recommending in prose is the CORRECT, REQUIRED behavior per the drafting instructions -- do NOT reject a draft for doing this; only reject if a real, relevant file WAS available and the draft skipped citing it anyway. "NO CONFIDENT INEFFICIENCY" is a valid, correct outcome when the evidence genuinely shows none -- do NOT reject it under the hedging rule. Reject only if: it invents a file/symbol not in the evidence, it contradicts the evidence (claims a task/history entry says something the record does not), it skips the ALREADY-DETERMINISTIC CHECK when AVAILABLE FILES were provided, it re-proposes something already present in the fetched file content, or NOW WHAT is vague/unbounded AND a real, relevant file from AVAILABLE FILES existed but was not cited.';
const PIPELINE_DEBRIEF_COMPLETENESS_QUESTION = 'Does it contain all four sections (WHAT, SO WHAT, ALREADY-DETERMINISTIC CHECK, NOW WHAT) or a justified NO CONFIDENT INEFFICIENCY, with SO WHAT flagging specific model calls as mechanically decidable (cited) and NOW WHAT (if present) bounded to 2-3 items each naming a stage + deterministic mechanism + a real src/ file when one genuinely fits (omitting the Files: line in prose is correct and complete when AVAILABLE FILES was empty or none fit) -- all grounded in the real evidence rather than invented?';

const CAPABILITY_DEBRIEF_REVIEW_GUIDANCE = 'This is a capability_debrief task: the implement draft is DELIBERATELY an advisory prose report, not code or a diff. A deterministic scan found a task source that keeps FAILING on a small-tier model lane (timeouts, degenerate output, errors) while a larger lane finishes the same work, and the report must say why and propose smaller scoped work so the task fits a smaller model. Judge it on: (1) does CAUSE name exactly one of the four cause classes (prompt/context too large, several jobs in one call, a mechanically decidable call, needs reasoning depth the tier lacks) and ground it in the evidence (numCtx, prompt size, stage, wall time, the paired larger-lane result) rather than assert it? (2) does EVIDENCE cite specific tasks, attempts and numbers that appear in the bundle? (3) is NOW WHAT at most 2-3 concrete, bounded proposals, each naming the exact stage or prompt to split, trim or make deterministic and how the scorecard would show it worked, citing only files from AVAILABLE FILES? "NOT SHRINKABLE AT THIS TIER -- <reason>" is a valid, correct outcome when the evidence supports it -- do NOT reject it. Reject only if it invents a file/symbol/metric not in the evidence, contradicts the evidence, blames the task when the bundle flags the lane as degraded, or proposes something vague or unbounded.';
const CAPABILITY_DEBRIEF_COMPLETENESS_QUESTION = 'Does it contain CAUSE (one named class, grounded), EVIDENCE (cited from the bundle) and either a NOW WHAT of at most 2-3 bounded proposals or a justified NOT SHRINKABLE AT THIS TIER line?';

const DOC_DRIFT_FIX_REVIEW_GUIDANCE = 'This is a doc_drift_fix task: a deterministic scan (drift-scan.js) found a static doc list out of sync with a live registry, and the evidence already gives the drafter every fact it needs -- the exact missing/stale names, the REAL priority number for each missing one (never guessed), the real current table rows to insert after, and any stale row\'s exact text to remove. Judge it as a small, mechanical edit, not a judgment call: (1) does it add ONE new row for every name in missingFromStatic, with the EXACT given priority number, and nothing else; (2) does it remove ONLY the exact stale rows given, verbatim; (3) does each new row\'s description come from the real fetched code shown (the harness hits/files), not invented behavior; (4) does it leave every OTHER row and all other content in the file completely untouched. Reject a draft that touches any row not named in missingFromStatic/staleInStatic, that uses a priority number different from the one given, that invents a description not grounded in the real fetched code, or that reformats/reorders existing rows beyond the specific add/remove asked for. An empty draft, or a "FALSE POSITIVE" claim, is NOT a valid "nothing to do" here -- the evidence already guarantees a real, fixable gap exists (drift-scan.js only flags a pair when it found a genuine difference); reject either and let it redraft.';
const DOC_DRIFT_FIX_COMPLETENESS_QUESTION = 'Does the diff add exactly the rows named in missingFromStatic (with the given priority, grounded description) and remove exactly the rows named in staleInStatic, touching nothing else in the file?';
const PIPELINE_FORENSICS_FIX_REVIEW_GUIDANCE = 'This task implements a human-CONFIRMED pipeline-fix candidate produced by a pipeline_forensics root-cause study (its full ranked report is in the candidate body). The change edits THIS pipeline\'s own src/. Judge it as a normal code change: does the diff actually do what the candidate\'s Solution describes, does it stay within the candidate\'s Files: line, and does it include (or make trivially checkable) the acceptance check the candidate named? Reject a diff that re-implements the ORIGINAL failed feature instead of fixing the pipeline mechanism, that is scoped far wider than the candidate, or that lands with no test/acceptance evidence for a behavioural change. An empty draft is NOT a valid "nothing to do" here -- it means the fix could not be produced.';

// The PLAN section of an adhoc task is drafted blind, before investigation -- this guarantee
// (never reject over a problem in the PLAN itself) was previously hoisted, unconditionally,
// above every adhoc carve-out in review-task.js; it now prefixes whichever resolution-specific
// body applies so a new resolution type structurally cannot miss it.
function adhocReviewGuidance(task) {
  let body = ADHOC_DIFF_GROUNDED_GUIDANCE;
  if (task.adhocResolution === 'decompose') body = ADHOC_DECOMPOSE_GUIDANCE;
  else if (task.adhocResolution === 'no-changes-needed') body = ADHOC_NO_CHANGES_GUIDANCE;
  const planGuidance = task.planWasGrounded ? ADHOC_GROUNDED_PLAN_GUIDANCE : ADHOC_BLIND_PLAN_GUIDANCE;
  return `${planGuidance}\n${body}`;
}
function adhocReviewCompletenessQuestion(task) {
  if (task.adhocResolution === 'decompose') return ADHOC_DECOMPOSE_COMPLETENESS_QUESTION;
  if (task.adhocResolution === 'no-changes-needed') return ADHOC_NO_CHANGES_COMPLETENESS_QUESTION;
  const ac = Array.isArray(task.acceptanceCriteria) ? task.acceptanceCriteria : [];
  if (ac.length) {
    return `This task's acceptance criteria are:\n${ac.map((c, i) => `${i + 1}. ${c}`).join('\n')}\n`
      + 'Does the IMPLEMENT diff satisfy EVERY criterion, and does the draft\'s "Acceptance:" block cite a real, concrete check (a command / grep / test with actual output) for each -- not a bare assertion? Reject if a criterion is left unmet or its check is hand-waved.';
  }
  return null;
}

// reasoningTier: 'high' puts adhoc on the worker-reasoning lane, which runs its own
// tiered LOCAL agentic draft ladder (harness-search -> read-only agentic -> write agentic
// in an isolated worktree -- see local-draft.js's draftAdhocBranch). 2026-09-01: no
// longer a Claude route.
registerTaskSource('adhoc', { priority: taskPriority('adhoc', 10), next: nextAdhocTask, apply: applyAdhocDiff, reasoningTier: 'high', reviewGuidance: adhocReviewGuidance, reviewCompletenessQuestion: adhocReviewCompletenessQuestion, reportClass: 'benefit', hubOrder: DEFAULT_HUB_ORDER, dependencyRelease: DEFAULT_DEPENDENCY_RELEASE });
// derived_task -- pipeline-DERIVED follow-up work routed here by brain_dump_sort when the
// source brain-dump entry carries a `raisedBy` (a pipeline_debrief Now-What item, a
// side-finding). Adhoc-shaped (domain:'adhoc', so drafts/applies via the exact adhoc
// agentic-write path -- resolveSourceName() resolves these to 'adhoc'), but its own row
// here so the operator can reprioritise / throttle / disable this whole class without
// touching genuine adhoc. Priority 48 = the self-maintenance band (brain_dump_sort 42,
// pipeline_forensics 44, path_prefetch_resolve 45), behind genuine adhoc(10) and NOT
// preempting deterministic sources. next-claimable-task.js honours this 48 rather than
// adhoc's 10 + BOT_ADHOC_PRIORITY_PENALTY. apply/reviewGuidance mirror adhoc's for the
// rare code path that looks this source up by its literal name.
registerTaskSource('derived_task', { priority: taskPriority('derived_task', 48), next: nextDerivedTask, apply: applyAdhocDiff, reasoningTier: 'high', reviewGuidance: adhocReviewGuidance, reviewCompletenessQuestion: adhocReviewCompletenessQuestion, reportClass: 'housekeeping', hubOrder: DEFAULT_HUB_ORDER, dependencyRelease: DEFAULT_DEPENDENCY_RELEASE });
// research_task (Brain Dump #1 follow-up, 2026-08-17): same "drop everything, personal
// task" priority tier as adhoc. reasoningTier: 'high' keeps it on the worker-reasoning
// lane, but research is the ONE draft path with no local implementation -- WebSearch/
// WebFetch are Claude-only. It runs only when a deployment opts research_task into
// AGENT_MANAGER_CLAUDE_SOURCES (with a token, unpaused); otherwise it blocks cleanly
// (local-draft.js's researchClaudeStatus). No `apply` registered here -- its target
// (SecondBrain) is outside repoRoot and has nothing to do with the tracked code repo's
// git state, the same "non-git write target" shape as secondbrain/brain_dump_sort/
// project_search/path_prefetch_resolve above, all of which applyTask() intercepts
// directly BEFORE writeArtifact() (the only thing that would ever read a registered
// `apply`) is reached -- see apply-task.js's own research branch instead. (Unlike those,
// still needs an explicit registerTaskSource() entry here since it's this package's own
// new source, not an existing one being extended.)
registerTaskSource('research_task', {
  priority: taskPriority('research_task', 10),
  next: nextResearchTask,
  reasoningTier: 'high',
});
registerTaskSource('trouble_log', { priority: taskPriority('trouble_log', 20), next: nextTroubleLogTask });
registerTaskSource('secondbrain', { priority: taskPriority('secondbrain', 40), next: nextSecondBrainTask });
// No `apply` key here, unlike arch_discovery/arch_import above -- writeArtifact() (called
// from apply-task.js) is only reached for domains that AREN'T one of the non-git special
// cases (secondbrain/project_search/deep_dive/brain_dump_sort) hardcoded in applyTask()
// itself. An `apply` registered here would be dead code: applyTask() intercepts
// domain==='brain_dump_sort' before writeArtifact() is ever called. See apply-task.js's
// applyBrainDumpSort branch instead.
// 2026-08-24, Grimmethy: "Register a profile and try it on one task type" -- the first
// real usage of model-profile-registry.js (see that file's own header for the incident
// this closes: a per-task-source model choice used to require env-var/shell-script
// plumbing with a stale-read window, not a config line). brain_dump_sort, not review, is
// the deliberate choice: tonight's earlier qwen2.5:3b-for-review experiment showed a
// small model hallucinating rejection reasons on a nuanced code-diff judgment call --
// brain_dump_sort is a much simpler categorization task (pick a folder/file/category/tags
// for one short note), closer to what a smaller model is actually good at, and its own
// review carve-out (buildVerdictPrompt's brain_dump_sort branch) already treats this
// source's output as "JSON metadata, not code" -- low blast radius if the experiment
// doesn't pan out (same reject-retry bounded budget every other source already has, not a
// new risk this profile introduces).
// think: false -- kept even without a hardcoded model (see below): guarantees
// brain_dump_sort's calls never break with "does not support thinking" regardless of
// which model ends up being the ambient default, the same protection this line has
// always given (originally against qwen2.5:3b specifically; confirmed live 2026-08-24:
// every single brain_dump_sort draft call failed outright with "Ollama HTTP 400:
// \"qwen2.5:3b\" does not support thinking" for as long as this profile forced that
// model with no think override, since local-draft.js's own call sites unconditionally
// requested think:true and had no way to know this profile's model couldn't honor it).
//
// 2026-09-18 (Grimmethy: "just don't use the 3B model until we've atomized enough tasks
// to warrant its use" -- root-caused live: worker-1's dedicated qwen2.5:3b lane was the
// dominant cause of a near-total pipeline throughput stall, hours of zero completions
// despite 250+ pending. worker-1 and worker-reasoning share the SAME physical GPU;
// brain_dump_sort's hardcoded model forced Ollama to evict+reload an ~18GB resident
// model on every single lane alternation, and that reload routinely exceeded the 240s
// HTTP timeout -- see gpu-arbiter.js's own header for why serializing the two lanes
// alone (already in place since 2026-09-08) isn't sufficient when they also disagree on
// which model must be resident): no `model` override at all -- model-provider.js's
// resolveModelProfile()/draft-context.js's resolveDraftContext() already fall back to
// `LOCAL_MODEL` (process.env.LOCAL_MODEL, i.e. whatever the claiming worker's own
// ambient model is) the moment a profile omits `model`, so this now costs brain_dump_sort
// nothing in correctness while eliminating its whole reason to fight worker-reasoning
// over GPU residency. Deliberately no env override here (unlike the four standalone
// small-model call sites this same fix touches below) -- this profile registration is
// the one place a genuinely cheap dedicated model would be reintroduced later, once
// there's enough real atomized (small, well-scoped) task volume to justify paying for a
// second resident model again.
// No numCtx (2026-09-20): this profile used to pin num_ctx 8192 for the small qwen2.5:3b model. With the 27B behind it, that made every
// brain_dump_sort call ask Ollama for a DIFFERENT context than every other task's, and Ollama reloads the whole model on a context change --
// measured in the live worker log: brain_dump_sort calls at numCtx=8192 paid loadMs=55-70s, and the next normal call reloaded again (104s).
// It now takes the one pinned context (gpu-capacity.js PINNED_NUM_CTX) like everything else.
registerModelProfile('brain-dump-cheap-local', { backend: 'local', think: false });
registerTaskSource('brain_dump_sort', { priority: taskPriority('brain_dump_sort', 42), next: nextBrainDumpSortTask, modelProfile: 'brain-dump-cheap-local', deterministicReview: true, deterministicReviewValidate: brainDumpSortReviewValidate, reportClass: 'housekeeping', strictOutputOnly: true });
// brain_dump_resolution_check (2026-10-26): per-entry 'already fixed on master?' check.
// Evidence pack built BEFORE model call (capped ~3000 chars), deterministic validator
// downgrades 'yes' if evidence not grounded in pack. Never closes or edits entry text.
// Uses qwen3-vl:8b-instruct on rx580 lane (16384 numCtx). Registered here so this file
// is the single source of truth for the domain string.
const { next: nextBrainDumpResolutionCheck, apply: applyBrainDumpResolutionCheck, validate: validateBrainDumpResolutionCheck, localCall: localCallBrainDumpResolutionCheck } = require('./brain-dump-resolution-check.js');
registerTaskSource('brain_dump_resolution_check', {
  priority: taskPriority('brain_dump_resolution_check', 44),
  next: nextBrainDumpResolutionCheck,
  apply: applyBrainDumpResolutionCheck,
  modelProfile: 'qwen3-vl:8b-instruct',
  deterministicReview: true,
  deterministicReviewValidate: validateBrainDumpResolutionCheck,
  reportClass: 'housekeeping',
  strictOutputOnly: true,
});
// brain_dump_disposition (2026-09-16, HUB0119 1/4): the domain for the structured
// disposition decision on a brain-dump entry that must NOT become code work -- the
// counterpart of brain_dump_sort's requiresCode/requiresResearch routing. Registered here
// so this file is the single source of truth for the domain string (same
// domain===source convention brain_dump_sort uses above, which is what
// resolveSourceName()/_ensure_task_domains key off). strictOutputOnly:true mirrors
// brain_dump_sort exactly (structured decision output, no rawDiff); requiresWorktree:false
// is consumed by the apply-task.js branch (sibling HUB0119 3/4) so a disposition never
// spins up a git worktree. No auto-generator: next() returns null because tasks in this
// domain are produced by the apply-adhoc-diff.js routing (sibling 2/4), not by a source
// scanner. deterministicReviewValidate is intentionally null for now -- its consumers
// (review-task.js, reject-retry-check.js) guard with `typeof === 'function'` and safely
// fall through to the ordinary review path until sibling 2/4 supplies the real validator.
registerTaskSource('brain_dump_disposition', {
  priority: taskPriority('brain_dump_disposition', 43),
  next: () => null,
  modelProfile: 'brain-dump-cheap-local',
  deterministicReview: true,
  deterministicReviewValidate: null,
  reportClass: 'housekeeping',
  strictOutputOnly: true,
  requiresWorktree: false,
});
// Priority 45 -- right after brain_dump_sort (42) generates the held task in the first
// place, ahead of every other job type. A held task blocks real work from ever being
// drafted at all, so resolving it (or at least trying to) deserves to jump the queue,
// not compete on equal footing with routine backlog like arch_review/deep_dive.
// No `apply` registered here -- same reasoning as brain_dump_sort just above:
// applyTask() intercepts domain==='path_prefetch_resolve' before writeArtifact() (the
// only thing that would ever read a registered `apply`) is reached at all. See
// apply-task.js's own path_prefetch_resolve branch instead.
registerTaskSource('path_prefetch_resolve', {
  priority: taskPriority('path_prefetch_resolve', 45),
  next: nextPathPrefetchResolveTask,
  reportClass: 'housekeeping',
  strictOutputOnly: true,
});
// observability_review/observability_fix, performance_review/performance_fix -- moved
// to src/maintenance/observability-review.js and src/maintenance/performance-review.js
// (2026-08-23), registered near the bottom of this file alongside function_length_review.

// pipeline_self_audit (2026-08-19: "How can we turn this into a self improving
// process?"): see pipeline-self-audit.js's own header for the full design. Deterministic
// detection only -- reads queue/blocked/ fresh every call (not a persistent flags queue
// like observability/performance_review's, deliberately: this project's own history has
// already shown a persistent flags file can outlive the bug it was flagging, see
// task-sources.js's isLikelyMinified re-validation fix above) and files a real adhoc task
// once a failure cluster crosses CLUSTER_THRESHOLD, so the resulting fix goes through the
// exact same real-agentic-Claude-plus-human-confirmation path every other adhoc task
// does.
function nextPipelineSelfAuditTask() {
  const { pipelineDir, selfAuditCoveragePath, defaultDomain } = getConfig();
  const blockedDir = path.join(pipelineDir, 'queue', 'blocked');

  let names;
  try {
    names = fs.readdirSync(blockedDir).filter((f) => f.endsWith('.json'));
  } catch {
    return null;
  }

  const blockedTasks = [];
  for (const name of names) {
    try {
      blockedTasks.push(JSON.parse(fs.readFileSync(path.join(blockedDir, name), 'utf8')));
    } catch {
      // an unreadable/malformed blocked file is not itself evidence of a pattern -- skip it.
    }
  }

  let coverage;
  try {
    coverage = JSON.parse(readIfExists(selfAuditCoveragePath) || '{}');
  } catch {
    coverage = {};
  }

  const clusters = findAuditClusters(blockedTasks, coverage);
  if (clusters.length === 0) return null;

  const cluster = clusters[0];
  const task = buildAuditTask(cluster, defaultDomain);
  if (taskIdExistsInQueue(task.id)) return null;

  // Coverage is recorded by the CLI's markPipelineSelfAuditReported(), AFTER writeTask()
  // actually persists this task -- not here. Fixed 2026-08-20 (Grimmethy: "Last hours
  // report shows 0 tasks done... Has the self audit task been working?"): this used to
  // write coverage unconditionally before returning, but getNextTask()'s tier filter can
  // silently `continue` past (discard) a task whose resolved tier doesn't match the
  // caller's --tier -- back when this ran via domain:'adhoc' (always 'high' tier), a
  // --tier=low caller (worker-1) reaching this source generated a real task, this
  // function marked its signature "reported" forever, and getNextTask() then threw the
  // task away without ever calling writeTask(). Confirmed live: all 6 real clusters found
  // 2026-08-20 04:19-04:40 had a coverage entry but no task file anywhere in the queue --
  // every one silently burned. Now that this runs via domain:'default' (local model, 'low'
  // tier, see this function's own header for the 2026-08-20 move off Claude), the SAME
  // discipline still matters -- every next() function here is documented as a pure read
  // with no queue-write side effect (see getNextTask()'s own comment), and this honors it
  // regardless of which tier ends up claiming the result.
  return task;
}

// pipeline_health_audit (2026-08-24, Grimmethy: "that going looking needs to be an
// automated process. A task that happens just like any other hygiene task") -- see
// pipeline-health-audit.js's own header for the full incident this automates (three real
// live bugs found by hand in one investigation session: a structurally-broken model
// profile, a masked bash syntax error, orphaned processes holding the GPU lock). Time-
// gated (hourly, pipeline-health-audit.js's own isDue()/markChecked()), not signature-
// gated like pipeline_self_audit above -- there's no "cluster of similarly-failing
// blocked tasks" here, just a periodic live-system check.
//
// Same "don't mark done before the write persists" discipline as
// nextPipelineSelfAuditTask() above, with one addition specific to time-gating: a CLEAN
// check (no anomalies -- the common case) has no task/write to defer marking behind at
// all, so it marks checked immediately, right here, rather than leaving the pipeline
// re-running this same check every single tick for the rest of the hour with nothing to
// show for it.
function nextPipelineHealthAuditTask() {
  const { pipelineDir, defaultDomain } = getConfig();
  const instancesDir = path.join(pipelineDir, 'instances');
  const pipelineHealthAudit = require('./pipeline-health-audit.js');
  if (!pipelineHealthAudit.isDue(instancesDir)) return null;

  const logDir = path.join(require('os').homedir(), '.local', 'state', 'agent-manager', 'logs');
  const { anomalies, evidence } = pipelineHealthAudit.checkPipelineHealth({ pipelineDir, instancesDir, logDir });

  if (anomalies.length === 0) {
    pipelineHealthAudit.markChecked(instancesDir);
    return null;
  }

  // 2026-09-18 (pipeline hardening, confirmed live: 66 near-identical tasks piled up in
  // queue/pending/ over 3 days -- see pipeline-health-audit.js's own anomalySignature
  // header for the full incident). isDue()/markChecked() only stop the CURRENT tick from
  // re-filing within the same hour; the NEXT hourly check, if the underlying condition
  // is still true, had no memory of the last report at all and filed a fresh one every
  // time. Skip filing when a pending pipeline_health_audit task already covers this
  // EXACT same set of anomaly types (sameAnomalySignatures strips the volatile pids/
  // counts, so a still-true condition is recognized as a repeat, not a fresh incident) --
  // still marks checked so this doesn't re-run every tick for the rest of the hour.
  const pendingDir = path.join(pipelineDir, 'queue', 'pending');
  let pendingFiles = [];
  try { pendingFiles = fs.readdirSync(pendingDir).filter((f) => f.endsWith('.json')); } catch { /* pending/ missing -- nothing to dedup against */ }
  for (const f of pendingFiles) {
    let existing;
    try { existing = JSON.parse(fs.readFileSync(path.join(pendingDir, f), 'utf8')); } catch { continue; }
    if (existing.source !== 'pipeline_health_audit') continue;
    const existingAnomalies = existing.promptContext && existing.promptContext.anomalies;
    if (!Array.isArray(existingAnomalies)) continue;
    if (pipelineHealthAudit.sameAnomalySignatures(anomalies, existingAnomalies)) {
      pipelineHealthAudit.markChecked(instancesDir);
      return null;
    }
  }

  const id = `pipeline-health-audit-${Date.now()}`;
  if (taskIdExistsInQueue(id)) return null;
  // 2026-09-15: markChecked() used to run ONLY on the clean (no-anomaly) branch above --
  // harmless while this was only ever reached through getNextTask()'s priority ladder
  // (rarely, if ever, in practice), but pipeline-health-audit-sweep.js now guarantees
  // this runs every watchdog tick regardless of backlog. Without marking checked here
  // too, a persisting anomaly (a still-hung Ollama backend, a still-duplicated worker
  // daemon) would re-file a fresh Date.now()-keyed task on EVERY tick until the
  // underlying problem is actually fixed -- confirmed live within minutes of wiring the
  // always-run sweep in (2 near-duplicate tasks filed 6 minutes apart for the same
  // still-live duplicate-worker-1 anomaly). One filed task per hour is still a real,
  // timely alert; a new one every ~30s-2min is queue spam, not observability.
  pipelineHealthAudit.markChecked(instancesDir);

  const evidenceText = [
    `${anomalies.length} anomal${anomalies.length === 1 ? 'y' : 'ies'} found by a deterministic live-system check:`,
    ...anomalies.map((a) => `- ${a}`),
    '',
    'Raw evidence:',
    JSON.stringify(evidence, null, 2),
  ].join('\n');

  return {
    id,
    domain: defaultDomain,
    source: 'pipeline_health_audit',
    title: `Pipeline health audit: ${anomalies[0].slice(0, 100)}${anomalies.length > 1 ? ` (+${anomalies.length - 1} more)` : ''}`,
    // `anomalies` (the raw list, alongside the human-readable evidenceText) is what the
    // dedup check above compares future runs against -- see its own comment.
    promptContext: { evidenceText, anomalies },
  };
}

// Called once from the CLI, only after writeTask() has actually persisted a
// pipeline_health_audit task to pending/ -- same reasoning as
// markPipelineSelfAuditReported below (avoid marking the hourly clock forward before
// the finding is confirmed to have actually reached the queue).
// ui_visibility_audit (2026-08-24, Grimmethy: "How do we look for functions and code
// that should have a display in the ui?" -> "build 1 now" for the endpoint-audit half;
// see ui-visibility-audit.js's own header for the full detection design and its
// confirmed-live tradeoffs). Same time-gated (hourly), candidate-not-verdict, harness-
// grounded shape as nextPipelineHealthAuditTask() right above -- the finding here is a
// Flask route with no reference in any scanned frontend source file, which may be a
// real "backend logic with no UI display" gap (confirmed live: /api/hardware/stats) or
// a deliberately non-dashboard endpoint (confirmed live: /api/ping, /api/alerts -- both
// allowlisted in ui-visibility-audit.js itself once their own docstrings explained why),
// so the plan/implement prompts explicitly ask the harness-grounded model to read the
// route's own code before concluding anything, same discipline pipeline_health_audit's
// "transient hiccup vs. real bug" framing already established.
function nextUiVisibilityAuditTask() {
  const { pipelineDir, repoRoot, defaultDomain } = getConfig();
  const instancesDir = path.join(pipelineDir, 'instances');
  const uiVisibilityAudit = require('./ui-visibility-audit.js');
  if (!uiVisibilityAudit.isDue(instancesDir)) return null;

  const { candidates, evidence } = uiVisibilityAudit.auditUiVisibility({ repoRoot });

  if (candidates.length === 0) {
    uiVisibilityAudit.markChecked(instancesDir);
    return null;
  }

  const id = `ui-visibility-audit-${Date.now()}`;
  if (taskIdExistsInQueue(id)) return null;

  const evidenceText = [
    `${candidates.length} backend route(s) found with no reference in any scanned frontend source file:`,
    ...candidates.map((c) => `- ${c.methods.join(',')} ${c.path} (app.py:${c.line})`),
    '',
    'Raw evidence:',
    JSON.stringify(evidence, null, 2),
  ].join('\n');

  return {
    id,
    domain: defaultDomain,
    source: 'ui_visibility_audit',
    title: `UI visibility audit: ${candidates[0].path}${candidates.length > 1 ? ` (+${candidates.length - 1} more)` : ''} has no dashboard caller`,
    promptContext: { evidenceText },
  };
}

// Called once from the CLI, only after writeTask() has actually persisted a
// ui_visibility_audit task to pending/ -- same reasoning as markPipelineHealthAuditChecked
// above.
// Called once from the CLI, only after writeTask() has actually persisted a
// pipeline_self_audit task to pending/ -- see nextPipelineSelfAuditTask()'s own comment
// for why the write moved here instead of living inside the generator.
function markPipelineSelfAuditReported(task) {
  const { selfAuditCoveragePath } = getConfig();
  const signature = task.promptContext && task.promptContext.signature;
  if (!signature) return;
  let coverage;
  try {
    coverage = JSON.parse(readIfExists(selfAuditCoveragePath) || '{}');
  } catch {
    coverage = {};
  }
  coverage[signature] = { reportedAt: new Date().toISOString(), taskId: task.id };
  fs.mkdirSync(path.dirname(selfAuditCoveragePath), { recursive: true });
  fs.writeFileSync(selfAuditCoveragePath, JSON.stringify(coverage, null, 2));
}

// pipeline_forensics (2026-09-01, see pipeline-forensics.js + forensic-bundle.js) -- the
// deep, report-producing sibling of pipeline_self_audit. Three triggers, checked in this
// order (most-specific human intent first, broadest background flag last):
//   1. an on-demand request file in queue/forensics-requests/
//   2. a needs-clarification cluster (>= CLARIFICATION_CLUSTER_THRESHOLD, same signature)
//   3. a low-shipped-value task source over a rolling 7-day window
// Every path builds ONE task carrying forensic-bundle.js's evidence blob (a contrast set
// of tasks that SUCCEEDED included) in promptContext.evidenceText. Coverage is recorded by
// the CLI's markPipelineForensicsReported() AFTER writeTask() persists -- same tier-filter
// lesson as nextPipelineSelfAuditTask().
function nextPipelineForensicsTask() {
  const { pipelineDir, forensicsCoveragePath, defaultDomain } = getConfig();
  const dbPath = process.env.AGENT_MANAGER_MODEL_STATS_DB_PATH || path.join(pipelineDir, 'model-stats.db');
  const now = Date.now();

  let coverage;
  try { coverage = JSON.parse(readIfExists(forensicsCoveragePath) || '{}'); } catch { coverage = {}; }

  const finish = (subject, { titleKey, triggerType, coverageKey, signatureFn, minSubjects = 2 }) => {
    const bundle = buildForensicBundle({ pipelineDir, dbPath, subject, signatureFn });
    // An explicit human request (on-demand) or a single named task runs with one subject;
    // the auto cluster/low-value triggers want >= 2 so there is genuinely a pattern.
    const floor = (subject.kind === 'task' || triggerType === 'on-demand') ? 1 : minSubjects;
    if (bundle.stats.subjectCount < floor) return null;
    const id = `pipeline-forensics-${slugifyForId(String(titleKey)).slice(0, 80)}-${now}`;
    if (taskIdExistsInQueue(id)) return null;
    return {
      id,
      domain: defaultDomain,
      source: 'pipeline_forensics',
      title: `Pipeline forensics: ${titleKey}`.slice(0, 140),
      promptContext: {
        evidenceText: bundle.evidenceText,
        signature: bundle.signature,
        subjectKind: subject.kind,
        subjectKey: subject.key,
        winnerIds: bundle.winnerIds,
        loserIds: bundle.loserIds,
        triggerType,
        coverageKey: coverageKey || bundle.signature,
      },
    };
  };

  // (1) on-demand -------------------------------------------------------------------
  const requestsDir = path.join(pipelineDir, 'queue', 'forensics-requests');
  let reqFiles = [];
  try {
    reqFiles = fs.readdirSync(requestsDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.json'))
      .map((e) => ({ full: path.join(requestsDir, e.name), name: e.name, mtime: fs.statSync(path.join(requestsDir, e.name)).mtimeMs }))
      .sort((a, b) => a.mtime - b.mtime);
  } catch { /* no requests dir */ }
  for (const f of reqFiles) {
    let req;
    try { req = JSON.parse(fs.readFileSync(f.full, 'utf8')); } catch { continue; }
    if (!req || (!req.taskId && !req.signature && !req.source)) continue;
    const subject = req.taskId ? { kind: 'task', key: req.taskId }
      : req.signature ? { kind: 'signature', key: req.signature }
        : { kind: 'source', key: req.source };
    const coverageKey = `request::${f.name}`;
    if (coverageEntryActiveLocal(coverage[coverageKey], now)) continue;
    // A signature request most often names a needs-clarification cluster signature, whose
    // members signatureForTask() cannot re-derive (generic blockedReason). Use the
    // clarification-aware signature for the subject match, same as the auto cluster path.
    const task = finish(subject, {
      titleKey: `on-demand ${subject.kind} "${subject.key}"`,
      triggerType: 'on-demand',
      coverageKey,
      signatureFn: subject.kind === 'signature' ? pipelineForensics.signatureForClarificationTask : undefined,
    });
    if (task) { task.promptContext._requestFile = f.full; return task; }
  }

  // (2) needs-clarification cluster ------------------------------------------------
  const ncDir = path.join(pipelineDir, 'queue', 'needs-clarification');
  const ncRecords = [];
  try {
    for (const name of fs.readdirSync(ncDir).filter((n) => n.endsWith('.json'))) {
      try { ncRecords.push({ task: JSON.parse(fs.readFileSync(path.join(ncDir, name), 'utf8')) }); } catch { /* skip */ }
    }
  } catch { /* no dir */ }
  const clusters = pipelineForensics.findClarificationClusters(ncRecords, coverage, now);
  if (clusters.length) {
    const c = clusters[0];
    const task = finish({ kind: 'signature', key: c.signature }, {
      titleKey: `${c.tasks.length} needs-clarification tasks, same signature (${c.signature})`,
      triggerType: 'needs-clarification-cluster',
      coverageKey: c.signature,
      signatureFn: pipelineForensics.signatureForClarificationTask,
    });
    if (task) return task;
  }

  // (3) low-value source ---------------------------------------------------------
  const systemReport = require('./system-report.js');
  const endIso = new Date(now).toISOString();
  const startIso = new Date(now - pipelineForensics.VALUE_WINDOW_DAYS * 86400000).toISOString();
  const windowTasks = systemReport.scanTaskActivity(pipelineDir, startIso, endIso);
  const acct = systemReport.computeTimeAccounting(dbPath, windowTasks, startIso, endIso);
  if (acct) {
    const mergedIds = new Set();
    try {
      const doneDir = path.join(pipelineDir, 'queue', 'done');
      for (const name of fs.readdirSync(doneDir).filter((n) => n.endsWith('.json'))) {
        try {
          const t = JSON.parse(fs.readFileSync(path.join(doneDir, name), 'utf8'));
          if (t && t.mergedAt) mergedIds.add(t.id);
        } catch { /* skip */ }
      }
    } catch { /* no done dir */ }
    const offender = pipelineForensics.findLowValueSource(windowTasks, mergedIds, acct.hypotheticalCostBySource, coverage, now);
    if (offender) {
      const task = finish({ kind: 'source', key: offender.source }, {
        titleKey: `"${offender.source}" — $${offender.hypCost.toFixed(2)} est. API cost, ${(offender.benefitRatio * 100).toFixed(0)}% benefit, ${offender.shipped} shipped over ${pipelineForensics.VALUE_WINDOW_DAYS}d`,
        triggerType: 'low-value-source',
        coverageKey: `value::${offender.source}`,
      });
      if (task) { task.promptContext._cooldownDays = pipelineForensics.VALUE_COOLDOWN_DAYS; return task; }
    }
  }

  return null;
}

// Local copy of pipeline-forensics.js's coverageEntryActive (avoids a second import line
// for a 3-line predicate; kept identical -- an entry with a future eligibleAgainAt is
// still active, one whose eligibleAgainAt has passed is not).
// Called once from the CLI, only after writeTask() persists a pipeline_forensics task.
function markPipelineForensicsReported(task) {
  const { forensicsCoveragePath } = getConfig();
  const ctx = task.promptContext || {};
  const key = ctx.coverageKey || ctx.signature;
  if (!key) return;
  let coverage;
  try { coverage = JSON.parse(readIfExists(forensicsCoveragePath) || '{}'); } catch { coverage = {}; }
  const entry = { reportedAt: new Date().toISOString(), taskId: task.id, triggerType: ctx.triggerType || 'unknown' };
  if (ctx._cooldownDays) entry.eligibleAgainAt = new Date(Date.now() + ctx._cooldownDays * 86400000).toISOString();
  coverage[key] = entry;
  fs.mkdirSync(path.dirname(forensicsCoveragePath), { recursive: true });
  fs.writeFileSync(forensicsCoveragePath, JSON.stringify(coverage, null, 2));
  // Consume an on-demand request file so it doesn't re-fire.
  if (ctx._requestFile) { try { fs.unlinkSync(ctx._requestFile); } catch { /* raced */ } }
}

// pipeline_debrief (2026-09-06, "The Debrief" concept -- see debrief-bundle.js). A
// structured What/So-What/Now-What retrospective over a bounded, chronological window of
// queue/done/ tasks that SHIPPED, rather than a cluster of tasks that failed. Cursor-based
// (like changeReviewCursorPath's commit walk), not signature-keyed like the coverage files
// above: `debriefCoveragePath` holds a single lastDebriefedAt, and the next window always
// starts right after it -- so windows never overlap and every done/ task is eventually
// covered exactly once, in order. debrief-bundle.js's own MIN_WINDOW_TASKS floor means this
// simply returns null (not "due yet") until enough NEW done/ tasks have accumulated past the
// cursor -- no separate time-based gate needed, since a small trickle of done/ tasks doesn't
// need a debrief on a clock, it needs one once there's enough of a batch to find a pattern in.
function nextPipelineDebriefTask() {
  const { pipelineDir, debriefCoveragePath, defaultDomain } = getConfig();
  const dbPath = process.env.AGENT_MANAGER_MODEL_STATS_DB_PATH || path.join(pipelineDir, 'model-stats.db');
  const now = Date.now();

  let coverage;
  try { coverage = JSON.parse(readIfExists(debriefCoveragePath) || '{}'); } catch { coverage = {}; }

  const bundle = debriefBundle.buildDebriefBundle({ pipelineDir, dbPath, sinceIso: coverage.lastDebriefedAt, now });
  if (!bundle.evidenceText) return null;

  // Deterministic id (windowEnd only, NO Date.now() suffix) -- confirmed live 2026-09-06:
  // two workers (worker-1, worker-p40) ticked ~335ms apart, both read the SAME
  // debrief-coverage.json cursor (neither had written markPipelineDebriefReported() yet),
  // computed the IDENTICAL window, and a trailing `-${now}` made their ids differ, so
  // taskIdExistsInQueue(id) below -- which already scans queue/drafting/*/ specifically to
  // catch exactly this cross-worker race -- never saw the collision and both ended up
  // independently drafting (and, left alone, would have both archived) the same 25 tasks.
  // windowEnd is a real done/ task's own terminal timestamp; once a debrief consumes it the
  // cursor moves past it forever, so it can never recur as a windowEnd again -- safe as the
  // sole idempotency key, and it's the SAME "no Date.now() in the id" trick every truly
  // idempotent generator in this file already relies on (e.g. AC-NNN-keyed fulfillment ids).
  const id = `pipeline-debrief-${slugifyForId(bundle.windowEnd).slice(0, 60)}`;
  if (taskIdExistsInQueue(id)) return null;

  return {
    id,
    domain: defaultDomain,
    source: 'pipeline_debrief',
    title: `Pipeline debrief: ${bundle.taskIds.length} completed tasks, ${bundle.windowStart.slice(0, 10)}..${bundle.windowEnd.slice(0, 10)}`.slice(0, 140),
    promptContext: {
      evidenceText: bundle.evidenceText,
      taskIds: bundle.taskIds,
      contrastIds: bundle.contrastIds,
      windowStart: bundle.windowStart,
      windowEnd: bundle.windowEnd,
    },
  };
}

// capability_debrief (design note section 5a, docs/design-notes/capability-routing-and-benchmarking.md): a failure cluster in the capability ledger (a source
// keeps failing on a small-tier lane while a larger lane finishes the same work) becomes ONE task for a larger local model to explain the failure and propose
// smaller scoped work. One task per cluster until it is debriefed; clusters on a lane the health probe flagged are skipped as hardware suspects.
function nextCapabilityDebriefTask() {
  const { pipelineDir, defaultDomain } = getConfig();
  const bundleLib = require('./capability-debrief-bundle.js');
  const { sharedInstancesDir } = require('./instances-dir.js');
  const laneHealth = require('./lane-health.js');
  const instancesDir = sharedInstancesDir(pipelineDir);
  const dbPath = process.env.AGENT_MANAGER_MODEL_STATS_DB_PATH || path.join(pipelineDir, 'model-stats.db');

  let entries;
  try { entries = bundleLib.readLedgerEntries(pipelineDir); } catch { return null; }
  const clusters = bundleLib.pendingClusters(
    bundleLib.collectFailureClusters(entries, { isDegraded: (lane, from, to) => laneHealth.laneDegradedBetween(instancesDir, lane, from, to) }),
    instancesDir,
  );
  for (const cluster of clusters) {
    const key = bundleLib.clusterKey(cluster);
    // Deterministic id (no Date.now()): two workers ticking together must compute the same id so taskIdExistsInQueue() sees the collision.
    const id = `capability-debrief-${crypto.createHash('sha1').update(key).digest('hex').slice(0, 12)}`;
    if (taskIdExistsInQueue(id)) continue;
    const bundle = bundleLib.buildCapabilityDebriefBundle({ pipelineDir, dbPath, cluster, entries });
    return {
      id,
      domain: defaultDomain,
      source: 'capability_debrief',
      title: `Capability debrief: ${cluster.source} on ${cluster.model} (${cluster.failures} x ${cluster.signature.split(':')[0]})`.slice(0, 140),
      promptContext: {
        evidenceText: bundle.evidenceText,
        clusterKey: key,
        clusterSource: cluster.source,
        clusterModel: cluster.model,
        taskIds: bundle.subjectIds,
        contrastIds: bundle.contrastIds,
      },
    };
  }
  return null;
}

// Called once from the CLI, only after writeTask() persists a pipeline_debrief task --
// advances the cursor PAST this window (windowEnd) so the next call never re-selects any of
// these same done/ tasks, same "record coverage only after the write actually landed" lesson
// nextPipelineForensicsTask()'s own comment names.
// doc_drift_fix (2026-09-06, "Project Documentation" concept -- see drift-fix.js's own
// header for the full incident). drift-scan.js already runs every watchdog tick and
// writes queue/drift-flags.json, but nothing ever consumed it into a real fix -- this
// closes that loop. Deliberately reads the ALREADY-WRITTEN flags file rather than
// re-running drift-scan.js itself (cheap, avoids a redundant subprocess spawn on every
// worker's own generator tick; the watchdog's own tick keeps the file fresh to within
// its own cadence, same "read what the periodic scanner already wrote" shape
// nextPipelineHealthAuditTask/nextUiVisibilityAuditTask already use for their own
// advisory flags).
function nextDriftFixTask() {
  const { pipelineDir, repoRoot, defaultDomain, driftFixCoveragePath } = getConfig();

  const flags = driftFix.readFlags(pipelineDir);
  const fixable = driftFix.fixableFlags(flags);
  if (!fixable.length) return null;

  let coverage;
  try { coverage = JSON.parse(readIfExists(driftFixCoveragePath) || '{}'); } catch { coverage = {}; }

  for (const flag of fixable) {
    const signature = driftFix.signatureFor(flag);
    if (coverage[signature]) continue; // this exact gap-state already has a task filed

    const evidence = driftFix.buildFixEvidence(repoRoot, flag);
    if (!evidence) continue; // pair definition or file moved on since the flag was written -- skip, don't guess

    // Real, deterministic priority values straight from the live registry -- never
    // something the drafting model has to guess or verify itself.
    const registered = getRegisteredSources();
    const priorities = {};
    for (const name of flag.missingFromStatic || []) {
      const reg = registered.find((s) => s.name === name);
      if (reg) priorities[name] = reg.priority;
    }

    const id = `doc-drift-fix-${slugifyForId(signature).slice(0, 90)}`;
    if (taskIdExistsInQueue(id)) continue;

    return {
      id,
      domain: defaultDomain,
      source: 'doc_drift_fix',
      title: `Fix documentation drift: ${flag.label}`.slice(0, 140),
      promptContext: {
        label: flag.label,
        staticFile: evidence.staticFile,
        missingFromStatic: flag.missingFromStatic || [],
        staleInStatic: flag.staleInStatic || [],
        priorities,
        insertAfter: evidence.insertAfter,
        staleRows: evidence.staleRows,
        signature,
      },
    };
  }
  return null;
}

// Called once from the CLI, only after writeTask() persists a doc_drift_fix task --
// coverage is keyed on the exact gap-state signature (drift-fix.js's own signatureFor),
// which can never recur once genuinely fixed, so this is a "report once, forever" cover,
// same discipline as pipeline_self_audit's own signature coverage.
function markDriftFixReported(task) {
  const { driftFixCoveragePath } = getConfig();
  const signature = task.promptContext && task.promptContext.signature;
  if (!signature) return;
  let coverage;
  try { coverage = JSON.parse(readIfExists(driftFixCoveragePath) || '{}'); } catch { coverage = {}; }
  coverage[signature] = { reportedAt: new Date().toISOString(), taskId: task.id };
  fs.mkdirSync(path.dirname(driftFixCoveragePath), { recursive: true });
  fs.writeFileSync(driftFixCoveragePath, JSON.stringify(coverage, null, 2));
}

// staleness_audit (2026-08-22, see staleness-audit.js's own header for the full design):
// per-task counterpart to nextPipelineSelfAuditTask() right above -- reads queue/blocked/
// and queue/needs-clarification/ fresh every call (same "no persistent flags file that
// can outlive the thing it's flagging" reasoning), files a real task once an individual
// stale/likely-fabricated task survives staleness-audit.js's deterministic filter, so the
// premise-recheck goes through the same harness-grounded local-model path
// pipeline_self_audit's own fix-drafting already proves works end-to-end without Claude.
function nextStalenessAuditTask() {
  const { pipelineDir, stalenessAuditCoveragePath, defaultDomain, repoRoot } = getConfig();

  const candidateTasks = [];
  for (const dirName of ['blocked', 'needs-clarification']) {
    const dir = path.join(pipelineDir, 'queue', dirName);
    let names;
    try {
      names = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    } catch {
      continue;
    }
    for (const name of names) {
      try {
        candidateTasks.push(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')));
      } catch {
        // an unreadable/malformed task file is not itself evidence of staleness -- skip it.
      }
    }
  }

  let coverage;
  try {
    coverage = JSON.parse(readIfExists(stalenessAuditCoveragePath) || '{}');
  } catch {
    coverage = {};
  }

  // repoRoot enables the fourth criterion (possibly-resolved -- real commits landed
  // since the task was filed, touching files it names, see staleness-audit.js's own
  // header on findFilesTouchedSince): a real git log per candidate file, best-effort and
  // non-fatal on any failure, but genuinely slower than the other three pure-JSON checks
  // when queue/blocked/ is large -- acceptable here since this runs as an occasional
  // background task-generation tick, never on an interactive path.
  const candidates = findStalenessCandidates(candidateTasks, coverage, Date.now(), { repoRoot });
  if (candidates.length === 0) return null;

  // Domain-fair pick, not plain oldest-first (2026-08-23, Grimmethy: "So why then does
  // adhoc tasks still show 35 blocked? It hasn't gone down" -- plain candidates[0] let
  // whichever domain held the globally-oldest task monopolize every tick; see
  // pickFairCandidate's own header in staleness-audit.js).
  //
  // Walk the fair ranking, candidate by candidate (2026-09-09, HUB0158):
  // buildStalenessAuditTask() returns NULL for a candidate whose title has no concrete
  // file:line ref (staleness-audit.js's titleHasFileLineRef gate) -- and that null used
  // to flow straight into taskIdExistsInQueue(task.id) below, throwing a TypeError on
  // EVERY tick while the same candidate got re-picked forever. A candidate that build
  // declines is marked skipped in the same coverage file markStalenessAuditReported()
  // writes (findStalenessCandidates() suppresses on exactly that key, for the same
  // cooldown as a normal report), then the walk moves to the next fair candidate.
  // pickFairCandidate() re-sorts the same remaining set each round, so repeated
  // extraction yields its full ranking without duplicating that sort here.
  const remaining = candidates.slice();
  while (remaining.length > 0) {
    const picked = pickFairCandidate(remaining, coverage);
    remaining.splice(remaining.indexOf(picked), 1);

    const task = buildStalenessAuditTask(picked, defaultDomain);
    if (task === null) {
      // Synthesize the exact shape markStalenessAuditReported() reads (promptContext.
      // originalTaskId/.originalDomain) so the skip lands in the same coverage file with
      // the same reportedAt/domain fields -- plus a reason recording WHY it was skipped.
      // No queue write is lost by stamping coverage here (unlike the "report after
      // writeTask()" discipline below, which exists because a REAL task may still be
      // discarded by a tier mismatch): nothing gets persisted for a skipped candidate.
      markStalenessAuditReported({
        id: null,
        promptContext: {
          originalTaskId: picked.task && picked.task.id,
          originalDomain: (picked.task && picked.task.domain) || null,
        },
        skippedReason: 'title has no file:line ref',
      });
      continue;
    }
    if (taskIdExistsInQueue(task.id)) continue;

    // Coverage written by markStalenessAuditReported(), AFTER writeTask() actually
    // persists this task -- not here. Same discipline nextPipelineSelfAuditTask() follows
    // and the same reason: every next() function here is a pure read with no queue-write
    // side effect (see getNextTask()'s own comment), so a tier mismatch discarding this
    // task must not have already marked it reported.
    return task;
  }
  return null;
}

// Called once from the CLI, only after writeTask() has actually persisted a
// staleness_audit task to pending/ -- see nextStalenessAuditTask()'s own comment for why.
function markStalenessAuditReported(task) {
  const { stalenessAuditCoveragePath } = getConfig();
  const originalTaskId = task.promptContext && task.promptContext.originalTaskId;
  if (!originalTaskId) return;
  let coverage;
  try {
    coverage = JSON.parse(readIfExists(stalenessAuditCoveragePath) || '{}');
  } catch {
    coverage = {};
  }
  // domain: the FLAGGED task's own domain (promptContext.originalDomain), not this
  // staleness-audit task's own domain (always defaultDomain) -- read by
  // pickFairCandidate() to track per-domain report throughput.
  const entry = {
    reportedAt: new Date().toISOString(),
    taskId: task.id,
    domain: (task.promptContext && task.promptContext.originalDomain) || null,
  };
  // set only on the skip path nextStalenessAuditTask() takes when buildStalenessAuditTask()
  // declined the candidate (no file:line ref in the title) -- no real task was ever filed
  // for it, hence taskId above is null and this is the only record of WHY it was skipped.
  if (task.skippedReason) entry.reason = task.skippedReason;
  coverage[originalTaskId] = entry;
  fs.mkdirSync(path.dirname(stalenessAuditCoveragePath), { recursive: true });
  fs.writeFileSync(stalenessAuditCoveragePath, JSON.stringify(coverage, null, 2));
}

// second_brain_opportunities (2026-09-02, Second Brain note "second-brain-recurring-
// sweep.md"): recurring sweep over Research/ and Ideas/ notes that turns "knowledge
// already filed" into "a scored, ranked opportunity a human can act on" -- see the note
// for the full resolved design. Coverage stamping (lastSweptAt/dismissed) happens
// entirely inside applySecondBrainOpportunities (apply-group-a.js), NOT here -- unlike
// staleness_audit's separate markXReported hook, there's no queue-write side effect to
// wait for; the coverage cursor only needs to reflect notes that actually got scored.
function walkMarkdownFiles(dir, depth = 0) {
  const out = [];
  if (depth > 5) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkMarkdownFiles(abs, depth + 1));
    else if (e.name.endsWith('.md')) out.push(abs);
  }
  return out;
}

// A note is PROMOTED (skip it) if it already has a downstream artifact: a "Queued as ...
// task `<id>`" line whose task reached done+merged, a matching Projects/<basename>.md, or
// a [[wikilink]] to it from any note under Projects/.
function isSecondBrainNotePromoted({ content, basename, pipelineDir, secondBrainDir, projectFiles }) {
  const queuedMatch = content.match(/Queued as .*task `([^`]+)`/);
  if (queuedMatch) {
    const rec = findTaskRecordById(pipelineDir, queuedMatch[1]);
    if (rec && rec.state === 'done' && rec.task && rec.task.mergedAt) return true;
  }
  const kebab = basename.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  for (const candidate of new Set([basename, kebab])) {
    if (fs.existsSync(path.join(secondBrainDir, 'Projects', `${candidate}.md`))) return true;
  }
  const wikilinkRe = new RegExp(`\\[\\[${basename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]\\]`);
  for (const projectContent of projectFiles) {
    if (wikilinkRe.test(projectContent)) return true;
  }
  return false;
}

function nextSecondBrainOpportunitiesTask() {
  const { pipelineDir, secondBrainDir, secondBrainOpportunitiesCoveragePath, defaultDomain } = getConfig();
  if (!secondBrainDir) return null;

  const notePaths = [
    ...walkMarkdownFiles(path.join(secondBrainDir, 'Research')),
    ...walkMarkdownFiles(path.join(secondBrainDir, 'Ideas')),
  ];
  if (notePaths.length === 0) return null;

  let coverage;
  try {
    coverage = JSON.parse(readIfExists(secondBrainOpportunitiesCoveragePath) || '{}');
  } catch {
    coverage = {};
  }
  const cooldownDays = Number(process.env.AGENT_MANAGER_SECOND_BRAIN_OPPORTUNITIES_COOLDOWN_DAYS) || 21;
  const cooldownMs = cooldownDays * 24 * 60 * 60 * 1000;
  const batchSize = Number(process.env.AGENT_MANAGER_SECOND_BRAIN_OPPORTUNITIES_BATCH) || 4;
  const now = Date.now();

  const projectFiles = walkMarkdownFiles(path.join(secondBrainDir, 'Projects'))
    .map((p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } });

  const candidates = [];
  for (const abs of notePaths) {
    const relPath = path.relative(secondBrainDir, abs);
    const entry = coverage[relPath];
    if (entry && entry.dismissed) continue;
    if (entry && entry.lastSweptAt && (now - new Date(entry.lastSweptAt).getTime()) < cooldownMs) continue;

    let content;
    let mtimeMs;
    try {
      content = fs.readFileSync(abs, 'utf8');
      mtimeMs = fs.statSync(abs).mtimeMs;
    } catch {
      continue;
    }
    const basename = path.basename(abs, '.md');
    if (isSecondBrainNotePromoted({ content, basename, pipelineDir, secondBrainDir, projectFiles })) continue;
    candidates.push({ relPath, content, mtimeMs });
  }
  if (candidates.length === 0) return null;

  candidates.sort((a, b) => a.mtimeMs - b.mtimeMs);
  const batch = candidates.slice(0, batchSize).map(({ relPath, content }) => ({ relPath, content }));

  const id = `second-brain-opportunities-${Date.now()}`;
  return {
    id,
    domain: defaultDomain,
    source: 'second_brain_opportunities',
    title: `Score ${batch.length} Second Brain opportunit${batch.length === 1 ? 'y' : 'ies'} (${batch.map((c) => c.relPath).join(', ')})`,
    promptContext: {
      candidates: batch,
      secondBrainOpportunitiesCoveragePath,
    },
  };
}

// postImplementCheck (2026-09-05): 8 of 8 blocked deep_dive tasks investigated shared one
// shape -- a write-up fabricating a specific class/function/architecture detail
// contradicting the real community file content it was given. See
// deep-dive-grounding-check.js's own header for the incident.
registerTaskSource('deep_dive', { priority: taskPriority('deep_dive', 82), gate: () => require('./deep-dive-switch.js').deepDiveEnabled(), next: nextDeepDiveTask, emptyApproval: true, skipImplementWhenNoRealFiles: true, reviewGuidance: DEEP_DIVE_REVIEW_GUIDANCE, reportClass: 'benefit', postImplementCheck: runDeepDiveGroundingCheck });
registerTaskSource('project_search', {
  priority: taskPriority('project_search', 85), next: nextProjectSearchTask, emptyApproval: true, preValidateCitedPaths: true, reviewGuidance: PROJECT_SEARCH_REVIEW_GUIDANCE, reportClass: 'benefit', harnessSearch: 'projectSearch',
  // Interchangeable searches pile up if generation ever leaks (1,196 queued 2026-10-20 to 10-23): keep the newest per project, archive the rest (expiry-sweep.js).
  expiry: { idPrefixes: ['project-search-'], findExpired: (args) => require('./project-search-duplicates.js').findDuplicateProjectSearch(args) },
});
// No `apply` key -- domain:defaultDomain (see buildAuditTask, moved off domain:'adhoc'
// 2026-08-20 to run on the local model instead of requiring Claude) means this
// falls through to the generic Group-B git-branch-diff apply path, same as arch_import
// right above. apply-task.js's own explicit `task.source === 'pipeline_self_audit'`
// awaiting-confirm gate (added the same day) still holds any real resulting diff for
// human confirmation, independent of domain.
registerTaskSource('pipeline_self_audit', { scope: 'core', gate: () => sourceEligibleHere({ scope: 'core' }), priority: taskPriority('pipeline_self_audit', 65), next: nextPipelineSelfAuditTask, emptyApproval: true, harnessSearch: 'archImport' });
// pipeline_forensics (2026-09-01) -- the deep, report-producing sibling. advisoryProse:
// its implement pass writes a ranked root-cause report, never a diff (see
// pipelineForensicsImplementPrompt). reasoningTier:'low' -- runs on the local model like
// every other reasoning worker; NOT added to AGENT_MANAGER_CLAUDE_SOURCES. apply
// (applyForensicsReport, apply-group-a.js): pass 1 holds the report at awaiting-confirm for
// a human; pass 2 (after the dashboard stamps forensicsReportConfirmedAt) files the
// RECOMMENDED FOLLOW-UP FIX as an AC-NNN candidate for pipeline_forensics_fix.
//
// Priority 44 -- deliberately ABOVE path_prefetch_resolve (45), which routinely re-attempts
// the SAME needs-clarification holds a forensic study wants to analyse and would otherwise
// win the generator's priority race indefinitely (2026-09-01, Grimmethy: "I'm not seeing
// forensics being queued by the workers. The system is defaulting to observability
// instead"). Unlike a backlog source, this one physically cannot flood the queue: a study
// is either human-filed (queue/forensics-requests/) or coverage-gated (one per failure
// signature forever, or a 21-day cooldown per low-value source), so ranking it high has no
// crowd-out cost. pipeline_forensics_fix sits just below it so a confirmed fix lands
// promptly too.
registerTaskSource('pipeline_forensics', { scope: 'core', gate: () => sourceEligibleHere({ scope: 'core' }),
  priority: taskPriority('pipeline_forensics', 44),
  next: nextPipelineForensicsTask,
  apply: applyForensicsReport,
  // pass 2 (post-confirm) appends the RECOMMENDED FOLLOW-UP FIX to
  // Docs/PIPELINE_FIX_CANDIDATES.md -- an additive doc write, already human-confirmed,
  // committed straight to master exactly like arch_discovery / observability_review.
  // (pass 1 still returns needsConfirmation before this ever commits.)
  directToMain: true,
  // NOT emptyApproval: the detector already guarantees a real subject to study, so an
  // empty implement response means the model failed to produce the report -- reject and
  // retry it, don't auto-approve nothing. (An "insufficient evidence" outcome is the
  // explicit "NO CLEAR ROOT CAUSE" line, which is non-empty.)
  advisoryProse: true,
  harnessSearch: 'archImport',
  reasoningTier: 'low',
  reportClass: 'housekeeping',
  reviewGuidance: PIPELINE_FORENSICS_REVIEW_GUIDANCE,
  reviewCompletenessQuestion: PIPELINE_FORENSICS_COMPLETENESS_QUESTION,
});
// pipeline_debrief (2026-09-06) -- the retrospective sibling of pipeline_forensics: same
// advisoryProse / awaiting-confirm / directToMain-free shape, but looking BACKWARD at work
// that shipped instead of forward at a fix for work that failed. Priority 95 (below every
// other reasoning worker here, including staleness_audit(91)) -- this is the least urgent
// source in the file by design: a debrief window only ever grows (debrief-bundle.js's own
// MIN_WINDOW_TASKS floor gates it, not a clock), so ranking it last has zero crowd-out cost
// and never starves a task that would otherwise fix something actually broken.
// capability_debrief (2026-10-17): priority 96, one below pipeline_debrief -- the least urgent source in the file. `probe: false` keeps the capability
// probing (capability-routing.js) from ever handing it to a small lane: explaining why a task does not fit a small model is a larger model's job.
registerTaskSource('capability_debrief', { scope: 'core', gate: () => sourceEligibleHere({ scope: 'core' }),
  priority: taskPriority('capability_debrief', 96),
  next: nextCapabilityDebriefTask,
  apply: applyCapabilityDebriefReport,
  advisoryProse: true,
  probe: false,
  harnessSearch: 'archImport',
  reasoningTier: 'low',
  reportClass: 'housekeeping',
  reviewGuidance: CAPABILITY_DEBRIEF_REVIEW_GUIDANCE,
  reviewCompletenessQuestion: CAPABILITY_DEBRIEF_COMPLETENESS_QUESTION,
});
registerTaskSource('pipeline_debrief', { scope: 'core', gate: () => sourceEligibleHere({ scope: 'core' }),
  priority: taskPriority('pipeline_debrief', 95),
  next: nextPipelineDebriefTask,
  apply: applyDebriefReport,
  // NOT emptyApproval: debrief-bundle.js's own MIN_WINDOW_TASKS floor already guarantees a
  // real, non-trivial window to report on, same reasoning as pipeline_forensics.
  advisoryProse: true,
  harnessSearch: 'archImport',
  reasoningTier: 'low',
  reportClass: 'housekeeping',
  reviewGuidance: PIPELINE_DEBRIEF_REVIEW_GUIDANCE,
  reviewCompletenessQuestion: PIPELINE_DEBRIEF_COMPLETENESS_QUESTION,
  // 2026-09-12: see pipeline-debrief-so-what-check.js's own header -- catches the
  // "generic aggregate SO WHAT claim, zero citation" failure BEFORE it ever reaches a
  // real review vote, with a closed-list of the real citation tokens available so the
  // resulting priorRejectionFeedback retry has something concrete to act on.
  postImplementCheck: runPipelineDebriefSoWhatCheck,
});
// doc_drift_fix (2026-09-06, "Project Documentation" concept -- see drift-fix.js's own
// header). Priority 68: real, if low-urgency, value -- a doc actively claiming
// completeness ("the rows below are every registered source") while silently missing 6
// real ones is worse than no table at all, but it's still housekeeping, not a code fix,
// so it sits below the candidate-fulfillment tier (70-73) and self_audit(65)'s own
// blocked-task-pattern urgency, well above the large background-generation sources
// (79-91) that would otherwise crowd it out indefinitely.
registerTaskSource('doc_drift_fix', { scope: 'core', gate: () => sourceEligibleHere({ scope: 'core' }),
  priority: taskPriority('doc_drift_fix', 68),
  next: nextDriftFixTask,
  // NOT emptyApproval: drift-fix.js's own fixableFlags() already guarantees a real,
  // concrete gap (a real missing/stale name list) before this ever mints a task, so an
  // empty draft means the model failed to act on evidence already handed to it.
  harnessSearch: 'archImport',
  reasoningTier: 'low',
  reportClass: 'housekeeping',
  reviewGuidance: DOC_DRIFT_FIX_REVIEW_GUIDANCE,
  reviewCompletenessQuestion: DOC_DRIFT_FIX_COMPLETENESS_QUESTION,
});
// Priority 90, just under staleness_audit(91) -- an operational incident (today's real
// example: every draft of one task type silently failing outright) can be actively
// costing real throughput/compute for as long as it goes unnoticed, closer in urgency to
// staleness_audit's "is this still worth chasing" recheck than pipeline_self_audit's
// slower blocked-task-cluster pattern.
registerTaskSource('pipeline_health_audit', { scope: 'core', gate: () => sourceEligibleHere({ scope: 'core' }), priority: taskPriority('pipeline_health_audit', 90), next: nextPipelineHealthAuditTask, emptyApproval: true, harnessSearch: 'archImport' });
// Priority 63, just under staleness_audit's own recheck neighborhood but well above the
// large background-generation sources (arch_import/arch_discovery etc, 79-83) -- a
// missing-UI finding is a real gap worth surfacing promptly, but (unlike
// pipeline_health_audit) it's never actively costing throughput or compute the way a
// live operational incident is, so it doesn't need to outrank those.
registerTaskSource('ui_visibility_audit', { scope: 'core', gate: () => sourceEligibleHere({ scope: 'core' }), priority: taskPriority('ui_visibility_audit', 63), next: nextUiVisibilityAuditTask, emptyApproval: true, harnessSearch: 'archImport' });
// apply: applyStalenessAuditVerdict (2026-08-23, Grimmethy: "We need to remove the human
// part of that step") -- this source's implement pass writes an advisory report, never a
// diff (see stalenessAuditImplementPrompt, prompts.js), so there is nothing for Group B's
// JSON-diff parser to apply and no branch to keep, same shape applyVerdictOnly already
// covers for unused_export/observability_review -- but this ALSO acts on the report's own
// explicit RECOMMENDATION: archive, moving the ORIGINAL flagged task to
// done/_archived_no_action/ automatically once the report has cleared review. See
// staleness-auto-archive.js's own header for the full reasoning and safety scoping.
registerTaskSource('staleness_audit', { priority: taskPriority('staleness_audit', 91), next: nextStalenessAuditTask, apply: applyStalenessAuditVerdict, advisoryProse: true, reviewGuidance: STALENESS_AUDIT_REVIEW_GUIDANCE, reviewCompletenessQuestion: STALENESS_AUDIT_COMPLETENESS_QUESTION, harnessSearch: 'archImport' });
// second_brain_opportunities (2026-09-02, see nextSecondBrainOpportunitiesTask above and
// apply-group-a.js's applySecondBrainOpportunities) -- housekeeping band, between
// staleness_audit and pipeline_debrief. advisoryProse: true, same as every other source
// here whose deliverable is a judgment call written as JSON/prose, not a diff.
registerTaskSource('second_brain_opportunities', { priority: taskPriority('second_brain_opportunities', 93), next: nextSecondBrainOpportunitiesTask, apply: applySecondBrainOpportunities, advisoryProse: true, reportClass: 'housekeeping' });

// --- Source: product_spec (Grimmethy, 2026-08-20: "The goal of the Agent Manager project
// is to create an automated systems development suite. It should build its own plugins...
// Is Agent Manager ready to start automatically building a CRM plugin?") -- the answer was
// no: every existing source either reacts to a problem already visible in EXISTING code
// (trouble_log, arch_review, pipeline_self_audit) or drafts one small human-specified diff
// (adhoc). None of them originate or maintain the one artifact a greenfield, many-feature
// build actually needs first: a living spec of what the product IS (entities, API shape,
// decisions already made) that every later feature-drafting task can be grounded against --
// without it, task #40 quietly reinvents a decision task #3 already made.
//
// Shape deliberately mirrors nextAdhocTask() immediately above: a human (or a future
// backlog-decomposition source) drops a request file into queue/product-spec-requests/,
// this claims the oldest unclaimed one, oldest-first, same "skip an in-queue id and keep
// looking" rule every other inbox-style source here already uses.
//
// TWO modes, resolved here at task-creation time so the pipeline never does an initial
// failing run (2026-08-30):
//   - GREENFIELD (the request file's `mode` is "greenfield", OR auto-detected: repoRoot
//     is not a git repo with real source yet): domain:defaultDomain (local model, 'low'
//     tier). The current spec doc + request text ARE the grounding, both handed to the
//     model directly -- there is no code to read, the spec INVENTS its entities. Uses
//     prompts.js's productSpecPlanPrompt / productSpecImplementPrompt via the normal
//     runPlanPass -> runImplementPass path.
//   - BROWNFIELD (`mode` is "brownfield", OR auto-detected: repoRoot is a git repo with
//     >=1 commit AND >=1 tracked source-extension file): the request describes structure
//     that already exists in code and is too big for one blind local pass (which
//     empty-blocks on a real codebase). nextProductSpecOutlineTask -- NOT
//     nextProductSpecTask -- claims it and emits a `product_spec_outline` task: the LOCAL
//     model, grounded by harness grep (harnessSearch:'archImport' -- propose QUERY: terms,
//     the harness greps the repo), decomposes the request into ordered `### AC-NNN`
//     section candidates in Docs/PRODUCT_SPEC_OUTLINE.md (reusing backlog_decomposition's
//     AC-NNN format + generic writer), and its apply also seeds Docs/PRODUCT_SPEC.md as an
//     ordered marker skeleton (product-spec-assembly.js). `product_spec_section` then
//     consumes that outline one AC at a time (nextCandidateFulfillmentTask), each section
//     drafted locally into its own skeleton block. No subscription agent anywhere -- see
//     the 2026-08-30 redesign (the earlier read-only Claude agentic pass was removed).
const SPEC_SOURCE_EXTS = new Set([
  '.py', '.js', '.jsx', '.ts', '.tsx', '.go', '.rs', '.java', '.rb', '.php',
  '.c', '.cc', '.cpp', '.h', '.cs', '.kt', '.swift', '.scala', '.ex', '.exs',
]);

// Robust binary: brownfield iff repoRoot is a git repo with at least one commit AND at
// least one tracked file with a source-code extension. Any error (not a git repo, no
// commits, git missing, timeout) -> 'greenfield', which is the pre-2026-08-30 behaviour
// and never regresses a working greenfield project.
function detectSpecMode(repoRoot) {
  const gitOpts = { cwd: repoRoot, encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] };
  try {
    const commits = parseInt(execFileSync('git', ['rev-list', '--count', 'HEAD'], gitOpts).trim(), 10);
    if (!Number.isFinite(commits) || commits < 1) return 'greenfield';
    const tracked = execFileSync('git', ['ls-files'], gitOpts).split('\n');
    for (const rel of tracked) {
      if (rel && SPEC_SOURCE_EXTS.has(path.extname(rel).toLowerCase())) return 'brownfield';
    }
    return 'greenfield';
  } catch {
    return 'greenfield';
  }
}
// Shared request-file reader for BOTH product_spec lanes. Scans
// queue/product-spec-requests/*.json oldest-first and returns the first request whose
// resolved specMode matches `laneMode` and whose lane-specific task id
// (`${idPrefix}-${requestId}`) is not already in the queue. promptContext is identical for
// both lanes; the caller wraps it in the lane's own task shape.
function readNextProductSpecRequest(laneMode, idPrefix) {
  const { pipelineDir, repoRoot, productSpecPath } = getConfig();
  const requestsDir = path.join(pipelineDir, 'queue', 'product-spec-requests');
  const specRelPath = path.relative(repoRoot, productSpecPath);

  let entries;
  try {
    entries = fs.readdirSync(requestsDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const files = entries
    .filter((e) => e.isFile() && e.name.endsWith('.json'))
    .map((e) => {
      const full = path.join(requestsDir, e.name);
      return { full, mtime: fs.statSync(full).mtimeMs };
    })
    .sort((a, b) => a.mtime - b.mtime);

  for (const f of files) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(f.full, 'utf8'));
    } catch {
      continue;
    }
    if (!parsed || typeof parsed.id !== 'string' || !parsed.id.trim() || typeof parsed.requestText !== 'string' || !parsed.requestText.trim()) continue;

    // Explicit `mode` in the request file wins; otherwise auto-detect. See this source's
    // header for the two modes.
    const explicitMode = parsed.mode === 'brownfield' || parsed.mode === 'greenfield' ? parsed.mode : null;
    const specMode = explicitMode || detectSpecMode(repoRoot);
    if (specMode !== laneMode) continue;

    const requestId = parsed.id.trim();
    if (taskIdExistsInQueue(`${idPrefix}-${requestId}`)) continue;

    // A missing spec doc is the legitimate bootstrap case (this is the FIRST request ever
    // filed for this project), not an error -- currentSpec is just the empty string and
    // the prompts are told explicitly that they are creating the doc, not editing it.
    const currentSpec = readIfExists(productSpecPath) || '';

    return {
      requestId,
      title: parsed.title,
      promptContext: {
        requestId,
        requestText: parsed.requestText,
        currentSpec,
        specExists: currentSpec.trim().length > 0,
        specRelPath,
        specMode,
      },
    };
  }

  return null;
}

// GREENFIELD lane: no real code to read yet -- the request text + current spec ARE the
// grounding. Unchanged local runPlanPass -> runImplementPass path (no reasoningTier, no
// special routing).
function nextProductSpecTask() {
  const r = readNextProductSpecRequest('greenfield', 'product-spec');
  if (!r) return null;
  return {
    id: `product-spec-${r.requestId}`,
    domain: getConfig().defaultDomain,
    source: 'product_spec',
    title: r.title || `Product spec: ${r.requestId}`,
    promptContext: r.promptContext,
  };
}
registerTaskSource('product_spec', { priority: taskPriority('product_spec', 15), next: nextProductSpecTask });

// BROWNFIELD lane, step 1 -- decompose the request into ordered `### AC-NNN` section
// candidates on the LOCAL model, grounded by harness grep. Mirrors backlog_decomposition
// (same AC-NNN format, same generic writer). applyProductSpecOutline additionally seeds
// Docs/PRODUCT_SPEC.md as an ordered marker skeleton so step 2 fills sections
// independently. Branch + human merge is the "approve this decomposition" gate -- no
// product_spec_section task can start until the outline doc is on repoRoot.
function nextProductSpecOutlineTask() {
  const r = readNextProductSpecRequest('brownfield', 'product-spec-outline');
  if (!r) return null;
  return {
    id: `product-spec-outline-${r.requestId}`,
    domain: getConfig().defaultDomain,
    source: 'product_spec_outline',
    title: r.title ? `Outline product spec: ${r.title}` : `Outline product spec into sections: ${r.requestId}`,
    promptContext: r.promptContext,
  };
}
registerTaskSource('product_spec_outline', {
  priority: taskPriority('product_spec_outline', 14),
  next: nextProductSpecOutlineTask,
  apply: ({ implementResponse }) => {
    const { productSpecOutlineCandidatesPath, productSpecPath } = getConfig();
    return applyProductSpecOutline({ implementResponse, candidatesPath: productSpecOutlineCandidatesPath, specPath: productSpecPath });
  },
  emptyApproval: true,          // "no sections needed for this request" is a valid, auto-approved outcome
  harnessSearch: 'archImport',  // plan pass proposes QUERY: terms; the harness greps the repo
});

// BROWNFIELD lane, step 2 -- draft each section, one AC-NNN at a time, in outline order. A
// candidate-fulfillment consumer of Docs/PRODUCT_SPEC_OUTLINE.md; each task's implement
// pass emits ONE Group-B `edit` replacing that section's `_(pending)_` marker block in
// Docs/PRODUCT_SPEC.md (product-spec-assembly.js / productSpecSectionImplementPrompt).
// Sections touch disjoint byte ranges so their branches merge cleanly regardless of order.
// NO emptyApproval -- a section it cannot draft should retry/escalate, not auto-close (the
// same reason arch_review drops emptyApproval on its fulfillment half). It ALSO gets its
// own harness grep pass on top of the files the outline already named (fetchedFiles).
registerTaskSource('product_spec_section', {
  priority: taskPriority('product_spec_section', 13),   // consumer outranks its generator
  next: nextProductSpecSectionTask,
  candidateFulfillment: true,
  candidatesPath: () => getConfig().productSpecOutlineCandidatesPath,
  candidateDocTitle: OUTLINE_DOC_TITLE,
  harnessSearch: 'archImport',
});

// --- Source: backlog_decomposition (2026-08-20, Grimmethy: "Build the backlog-
// decomposition source") -- the other half of the gap identified when this all started:
// product_spec answers "what does this product need"; this answers "what order do we
// build it in." Turns the confirmed spec into an ORDERED, dependency-aware sequence of
// real feature-implementation tasks instead of leaving a human to manually queue one
// request at a time.
//
// Deliberately does NOT invent a new candidate-doc format or a new fulfillment mechanism:
// ARCH_REVIEW_CANDIDATES.md's "### AC-NNN · Title / Strength: Strong / Files: .../ Problem:
// / Solution: / Benefits:" shape, its generic writer (applyArchDiscoveryCandidates,
// apply-group-a.js), and its generic one-at-a-time consumer (nextCandidateFulfillmentTask,
// this file) already do exactly what dependency ordering needs: candidates are appended to
// the doc in the order the drafter emits them, and the consumer scans the doc TOP TO
// BOTTOM, returning the first not-yet-queued Strong one -- so "list candidates in build
// order" in the prompt IS the dependency ordering mechanism, no separate scheduler needed.
// backlog_fulfillment (registered below) reuses arch_review's own
// buildPlanPrompt/buildImplementPrompt verbatim for the same reason -- turning one AC-NNN
// candidate into a real diff is the same job regardless of which doc it came from.
//
// Idempotency: the task id is derived from a hash of the spec's OWN content, not a
// separate coverage file -- taskIdExistsInQueue (shared by every source here) already
// means a given spec version can only ever be decomposed once (the done/ copy sticks
// around forever, exactly like every other terminal task here), and a REAL spec edit
// (caught by product_spec's own confirm gate) naturally produces a new hash, allowing a
// fresh decomposition without any extra bookkeeping.
function nextBacklogDecompositionTask() {
  const { productSpecPath, defaultDomain } = getConfig();
  const specText = readIfExists(productSpecPath);
  if (!specText || !specText.trim()) return null; // nothing to decompose until a spec exists

  const specHash = crypto.createHash('sha256').update(specText).digest('hex').slice(0, 12);
  const taskId = `backlog-decomposition-${specHash}`;
  if (taskIdExistsInQueue(taskId)) return null;

  return {
    id: taskId,
    domain: defaultDomain,
    source: 'backlog_decomposition',
    title: `Decompose product spec into an ordered backlog (spec ${specHash})`,
    promptContext: { specText, specHash },
  };
}
registerTaskSource('backlog_decomposition', {
  priority: taskPriority('backlog_decomposition', 17),
  next: nextBacklogDecompositionTask,
  apply: ({ implementResponse }) => {
    const { backlogCandidatesPath } = getConfig();
    return applyArchDiscoveryCandidates({ implementResponse, candidatesPath: backlogCandidatesPath, docTitle: '# Backlog' });
  },
});

// backlog_fulfillment: the consumer half, one candidate at a time, in the document order
// backlog_decomposition wrote them in. Priority 16 -- lower than backlog_decomposition's
// 17 (a lower number wins ties), same "every stage's own consumer outranks its own
// generator" convention arch_review (70, outranking arch_discovery's 80) already
// establishes -- draining an already-ordered backlog is more valuable than generating a
// new one when both have eligible work on the same tick. No `apply` key -- falls through
// to the generic Group-B git-branch-diff path, exactly like arch_review. NOT emptyApproval
// (same reasoning as pipeline_forensics_fix below): an empty draft means the fix could not
// be produced -> reject -> retry -> block for a human, never a silent approval.
registerTaskSource('backlog_fulfillment', {
  priority: taskPriority('backlog_fulfillment', 16),
  next: () => nextCandidateFulfillmentTask(getConfig().backlogCandidatesPath, 'backlog_fulfillment'),
  candidateFulfillment: true,
  candidatesPath: () => getConfig().backlogCandidatesPath,
  candidateDocTitle: '# Backlog Candidates',
});

// pipeline_forensics_fix (2026-09-01) -- consumes the AC-NNN candidates that
// applyForensicsReport files into Docs/PIPELINE_FIX_CANDIDATES.md, one at a time, into a
// real src/ diff on a pushed agent/<id> branch (generic Group B apply, like
// backlog_fulfillment -- no custom `apply`). The candidate's Files: line is always this
// pipeline's OWN src/..., so the study produces the fix PLAN and this produces the code;
// neither ever hand-builds the feature the original failed task was chasing. NOT
// emptyApproval: an empty fix draft means "couldn't produce the fix" -> reject -> retry ->
// block for a human, not a silent auto-close (same reasoning as observability_fix).
registerTaskSource('pipeline_forensics_fix', { scope: 'core', gate: () => sourceEligibleHere({ scope: 'core' }),
  priority: taskPriority('pipeline_forensics_fix', 43), // just below pipeline_forensics(44) -- see its comment
  next: () => {
    const task = nextCandidateFulfillmentTask(getConfig().pipelineFixCandidatesPath, 'pipeline_forensics_fix');
    // Lift the failure signature out of the AC block so apply-task.js's auto-drain can
    // requeue the exact tasks this study clustered once the fix lands (blocked-drain.js).
    // Prefer the explicit `Signature:` line applyForensicsReport now writes; fall back to
    // the `signature "…"` phrase in the title for candidates filed before that line existed.
    if (task && task.promptContext) {
      const body = task.promptContext.body || '';
      const m = body.match(/^Signature:\s*(.+)$/m) || body.match(/signature\s+"([^"]+)"/i);
      if (m) task.promptContext.signature = m[1].trim();
    }
    return task;
  },
  candidateFulfillment: true,
  // A pipeline_forensics_fix candidate is already the forensic study's decomposed
  // RECOMMENDED FOLLOW-UP FIX -- re-splitting it just files more forensic candidates that
  // get re-split forever (confirmed live 2026-09-01: AC-4..AC-12). The pass must produce a
  // real diff or output empty (-> blocked for a human).
  noCandidateSplit: true,
  candidatesPath: () => getConfig().pipelineFixCandidatesPath,
  candidateDocTitle: '# Pipeline Fix Candidates',
  harnessSearch: 'archImport',
  reportClass: 'benefit',
  reviewGuidance: PIPELINE_FORENSICS_FIX_REVIEW_GUIDANCE,
  // 2026-09-06: AC-16/AC-18 (real, duplicate pipeline_forensics_fix candidates) assumed
  // a prerequisite gate already existed in the codebase -- it never did. This source's
  // own noCandidateSplit:true means finalizeCandidateFulfillment's split-gated
  // premiseCheck hook could never have caught it (see candidate-premise-check.js's own
  // header for the full incident); postImplementCheck runs unconditionally on every
  // implement pass instead, checking the candidate's OWN stated premise against its real
  // fetched grounding. NOT wired onto pipeline_self_audit -- that source's tasks
  // describe a cross-task PATTERN (promptContext.evidenceText), not a single candidate
  // with a promptContext.body to premise-check.
  postImplementCheck: runPremiseCheckAsPostImplement,
});

// function_length_review/fix, observability_review/fix, performance_review/fix -- the
// "maintenance" task-source family (2026-08-23, Grimmethy: "Let's start with the modular
// approach with the intent to further separate it into a fully separate npm later"). That
// extraction happened (2026-08-27): the review modules now live in the out-of-tree
// agent-manager-hygiene plugin, which does its own register() wiring with the same
// injected-deps bag (getConfig / nextCandidateFulfillmentTask / taskIdExistsInQueue /
// taskPriority -- all still exported from this file). The pure detector files stay here
// (src/maintenance/*-scan.js), because staleness-fastpath.js re-runs their rules for the
// deterministic staleness recheck. Wire the plugin in via AGENT_MANAGER_REGISTER_PATH.

// generatedForRepoRoot stamps which repo's config was live when this task was generated.
// Several sources (project_search, deep_dive, arch_import, and anything reading a path
// derived from path.dirname(repoRoot) rather than repoRoot itself) resolve to the SAME
// absolute path regardless of which sibling repo under the same parent directory
// AGENT_MANAGER_REPO_ROOT currently points at -- switching a running pipeline to a new
// project does not isolate it from that shared backlog, and a task generated under one
// repoRoot can otherwise be claimed and applied against a totally different one if the
// pipeline gets repointed in between (reproduced live 2026-07-27: repointing at a fresh
// throwaway repo caused ~48 unrelated cross-project import candidates to be drafted and
// auto-approved against it). local-worker.ps1 checks this at claim time, before any
// local-model compute is spent, and blocks rather than silently proceeding on a mismatch.
function writeTask(task) {
  const { pipelineDir, repoRoot, jobTypeCountersPath } = getConfig();
  const dir = path.join(pipelineDir, 'queue', 'pending');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${task.id}.json`);
  // jobTypeOccurrence: cumulative "how many times has this job type run" counter (Job List
  // tab, 2026-08-23). Stamped onto the record at creation time from job-type-counters.js's
  // persistent store, which is what actually survives this task's own eventual
  // deletion/archiving -- the field on the record is a point-in-time snapshot for
  // debugging a specific task, not the source of truth itself.
  const jobTypeOccurrence = incrementJobTypeCounter(jobTypeCountersPath, resolveSourceName(task));
  // 2026-09-08, Grimmethy: root-caused live a requeued adhoc task's real audit trail
  // (needs-clarification cycles, staleness-flag notes, the requeue reasoning itself)
  // silently vanishing the moment it got re-claimed. nextAdhocTask() (task-sources.js's
  // own adhoc source) deliberately preserves an already-in-progress task's full history
  // (see its own "preserves history and other fields" test/comment, written specifically
  // because api_task_resolve_clarification depends on it) -- but this function, called
  // for EVERY source's next task including adhoc's, unconditionally reset history to []
  // and re-stamped `createdAt` to now, undoing that preservation one call later. A
  // genuinely brand-new task (every source except adhoc, and a first-time adhoc task)
  // has no history yet, so this only changes behavior for the case that matters: an
  // already-in-progress adhoc task being picked back up keeps its real history and its
  // real original createdAt instead of looking like it just sprang into existence.
  const hasExistingHistory = Array.isArray(task.history) && task.history.length > 0;
  const record = {
    ...task,
    generatedForRepoRoot: repoRoot,
    status: 'pending',
    createdAt: task.createdAt || new Date().toISOString(),
    jobTypeOccurrence,
    history: hasExistingHistory ? task.history : [],
  };
  if (!hasExistingHistory) appendHistoryEvent(record, 'created', task.source);
  fs.writeFileSync(file, JSON.stringify(record, null, 2));
  return file;
}

module.exports = {
  getNextTask, writeTask, taskIdExistsInQueue, isBrainDumpEntrySortable,
  nextTroubleLogTask, nextAdhocTask, nextDerivedTask, nextSecondBrainTask,
  nextCandidateFulfillmentTask, windowFetchedFileContent, nextProjectSearchTask,
  nextDeepDiveTask, nextBrainDumpSortTask,
  nextPathPrefetchResolveTask, nextResearchTask,
  parseStrongLeadsFromIndex,
  isTaskReady, pendingReadinessMap, isDependencySatisfied, isSoftDependencySatisfied, isEmptyImplementedNoop,
  findMergedReplacement,
  listSecondBrainTopLevel,
  nextPipelineSelfAuditTask, markPipelineSelfAuditReported,
  nextPipelineForensicsTask, markPipelineForensicsReported,
  nextPipelineDebriefTask, nextCapabilityDebriefTask, markPipelineDebriefReported,
  nextDriftFixTask, markDriftFixReported,
  nextPipelineHealthAuditTask, markPipelineHealthAuditChecked,
  nextUiVisibilityAuditTask, markUiVisibilityAuditChecked,
  nextStalenessAuditTask, markStalenessAuditReported,
  nextSecondBrainOpportunitiesTask,
  nextProductSpecTask,
  nextProductSpecOutlineTask,
  nextProductSpecSectionTask,
  nextBacklogDecompositionTask,
  existingQueuedTaskTitles,
  // Exported for the out-of-tree hygiene plugin (agent-manager-hygiene): its register.js
  // passes taskPriority through as an injected dep so plugin sources honor
  // AGENT_MANAGER_TASK_PRIORITIES overrides exactly like the built-ins do.
  taskPriority,
};

// CLI entry point: `node task-sources.js` -- writes one new pending task if one is found
// and nothing is already sitting in pending/. Safe to call on every worker tick.
//
// ensureRegistered() is called HERE, inside the CLI block, deliberately AFTER
// module.exports above rather than at module-load time: the consumer's registration file
// (AGENT_MANAGER_REGISTER_PATH) commonly imports taskIdExistsInQueue back FROM this same
// file (see README.md's example) -- calling ensureRegistered() any earlier would hand that
// require() an incomplete module.exports (Node's circular-require behavior) before
// taskIdExistsInQueue is actually defined on it.
if (require.main === module) {
  const { ensureRegistered } = require('./config.js');
  ensureRegistered();

  // `node task-sources.js --priority-map` prints {name: priority} for every registered
  // source and exits without touching pending/adhoc. Consumed by local-worker.ps1 so the
  // worker's claim order (which task in pending/ to pick up next) uses the SAME priority
  // ladder as generation order, instead of the old binary manual-vs-everything-else rank
  // that let a large pre-existing backlog starve a newer, higher-priority task indefinitely
  // (confirmed live 2026-07-25: a fresh brain_dump_sort task sat behind a 28-deep deep_dive
  // backlog despite outranking it on priority, because claim order never consulted priority).
  if (process.argv.includes('--priority-map')) {
    const map = {};
    for (const source of getRegisteredSources()) map[source.name] = source.priority;
    console.log(JSON.stringify(map));
    return;
  }

  // `node task-sources.js --pending-readiness` prints {taskId: boolean} for every task
  // currently sitting in pending/ -- see isTaskReady()'s own header comment. Same
  // "compute it once in JS, consume it from PowerShell" split as --priority-map above.
  if (process.argv.includes('--pending-readiness')) {
    console.log(JSON.stringify(pendingReadinessMap()));
    return;
  }

  // `node task-sources.js --approval-modes` prints {name: mode} for every registered
  // source -- the resolved three-tier approval mode (config.js's approvalModeOverrides,
  // falling back to defaultApprovalMode), consumed by apply-runner.ps1 so its automatic
  // loop only ever auto-claims 'auto'-tier approved tasks. Same split as --priority-map.
  if (process.argv.includes('--approval-modes')) {
    const { approvalModeOverrides, defaultApprovalMode } = getConfig();
    const map = {};
    for (const source of getRegisteredSources()) {
      map[source.name] = approvalModeOverrides[source.name] || defaultApprovalMode;
    }
    console.log(JSON.stringify(map));
    return;
  }

  // `node task-sources.js --dump-topology` (2026-08-26, Grimmethy: "I want a live pipeline
  // map... right now I don't have any way of visualizing the process") -- prints the REAL
  // registered source topology as JSON, read directly off the registry every time this
  // runs, so the dashboard's Pipeline Map tab can never drift out of sync with the actual
  // pipeline the way python/dashboard/app.py's own hand-maintained TASK_SOURCE_CATALOG (and
  // templates/index.html's JOB_TYPES, and README.md's own table) already have -- confirmed
  // live via queue-watchdog's own drift-scan the same night this was built: all three are
  // missing backlog_decomposition/backlog_fulfillment/pipeline_health_audit/product_spec/
  // ui_visibility_audit and still list observability_fix/performance_review as if they were
  // still registered the OLD way. Same "compute it once in JS, consume it elsewhere" split
  // as --priority-map/--approval-modes above, just carrying more per-source shape (the
  // flags/apply-hook/prompt-sharing detail those two thinner dumps don't).
  //
  // promptGroup: sources with reference-identical buildPlanPrompt/buildImplementPrompt
  // functions render as one shape in the map instead of duplicated boxes (e.g. arch_review/
  // arch_import_review/backlog_fulfillment all share archReviewPlanPrompt/
  // archReviewImplementPrompt) -- computed by object identity, never by name matching,
  // so it can't silently drift the way a hand-maintained "these three are the same" list
  // would.
  //
  // directToMain: read straight off each source's registration (ADR-0022 Stage G removed
  // the source-name literal this used to keep in sync with apply-task.js).
  if (process.argv.includes('--dump-topology')) {
    const sources = getRegisteredSources();
    const planGroupIds = new Map();
    const implementGroupIds = new Map();
    let nextGroupId = 1;
    const groupIdFor = (fn, map) => {
      if (fn == null) return null;
      if (!map.has(fn)) map.set(fn, `g${nextGroupId++}`);
      return map.get(fn);
    };
    // reasoningTier/workerType: the static tier a source registers (model-provider.js's
    // reasoningTierFor() default), and the worker lane name the dashboard shows for it.
    // candidatesPath/candidateDocTitle: resolved doc for a candidate-fulfillment source
    // (the lazy getter is called here so app.py's Job List "Available" column and
    // CANDIDATE_BACKLOG_SOURCES no longer need their own hand-maintained path mirrors) --
    // wrapped because the getter calls getConfig(), which can throw if repoRoot is unset.
    const TIER_TO_WORKER = { low: 'ornith', high: 'reasoning' };
    const dump = sources.map((source) => {
      const reasoningTier = source.reasoningTier || 'low';
      let candidatesPath = null;
      if (typeof source.candidatesPath === 'function') {
        try { candidatesPath = source.candidatesPath() || null; } catch { candidatesPath = null; }
      }
      return {
        name: source.name,
        slug: source.name.replace(/_/g, '-'),
        priority: source.priority ?? null,
        reasoningTier,
        workerType: TIER_TO_WORKER[reasoningTier] || 'ornith',
        // 'core' = audits agent-manager itself; skipped when another project is active (src/lib/source-scope.js).
        scope: source.scope || 'project',
        candidateFulfillment: !!source.candidateFulfillment,
        emptyApproval: !!source.emptyApproval,
        advisoryProse: !!source.advisoryProse,
        variantOf: source.variantOf || null,
        hasCustomApply: typeof source.apply === 'function',
        directToMain: source.directToMain === true,
        hasCandidatesPath: typeof source.candidatesPath === 'function',
        candidatesPath,
        candidateDocTitle: source.candidateDocTitle ?? null,
        planPromptGroup: groupIdFor(source.buildPlanPrompt, planGroupIds),
        implementPromptGroup: groupIdFor(source.buildImplementPrompt, implementGroupIds),
      };
    });
    console.log(JSON.stringify(dump));
    return;
  }

  const { pipelineDir, brainDumpPath } = getConfig();
  const pendingDir = path.join(pipelineDir, 'queue', 'pending');
  const draftingDir = path.join(pipelineDir, 'queue', 'drafting');
  const adhocDir = path.join(pipelineDir, 'queue', 'adhoc');
  const researchDir = path.join(pipelineDir, 'queue', 'research');
  // Checked pendingDir only until 2026-08-14 -- a claimed task moves OUT of pending/ into
  // drafting/<instanceId>/ within the same worker tick that claims it (see
  // local-worker.sh), well before the real plan/implement/critique work behind it is
  // done, so pending/ alone reads "empty" almost immediately after every claim regardless
  // of how deep the real backlog sitting in drafting/ already is. Confirmed live: 15+
  // project_search tasks piled up in drafting/ while this throttle kept seeding a new one
  // on every single ~30s tick, since it only ever saw an empty pending/. drafting/ is one
  // level deeper (per-instance subfolders), so this checks any *.json under any of those,
  // not just the top level.
  // Count of tasks in flight (drafting/ across every instance + pending/). The throttle is
  // bounded by the number of live lanes -- see generation-throttle.js.
  const inFlightFiles = [];
  if (fs.existsSync(draftingDir)) {
    for (const entry of fs.readdirSync(draftingDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const instanceDir = path.join(draftingDir, entry.name);
      try {
        for (const f of fs.readdirSync(instanceDir)) if (f.endsWith('.json')) inFlightFiles.push(path.join(instanceDir, f));
      } catch {
        // unreadable instance dir -- not counted, same non-fatal-skip convention as above
      }
    }
  }
  if (fs.existsSync(pendingDir)) {
    const pendingFiles = fs.readdirSync(pendingDir).filter((f) => f.endsWith('.json')).map((f) => path.join(pendingDir, f));
    const nodeId = process.env.AGENT_MANAGER_NODE_ID;
    if (nodeId) {
      const { claimableOnNode } = require('./node-affinity.js');
      const { laneAllowsSource, getLanes } = require('./lanes.js');
      const localLanes = getLanes().filter((lane) => lane.local);
      inFlightFiles.push(...pendingFiles.filter((file) => {
        let task;
        try { task = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return true; }
        if (task === null || typeof task !== 'object') return true;
        if (!claimableOnNode(task, nodeId)) return false;
        return Array.isArray(localLanes) && localLanes.some((lane) => laneAllowsSource(lane, task.source));
      }));
    } else {
      inFlightFiles.push(...require('./pending-in-flight.js').claimablePendingFiles(pendingFiles));
    }
  }
  const instancesDir = sharedInstancesDir(pipelineDir);
  const alreadyPending = generationThrottled(inFlightFiles.length, instancesDir);

  // An already-queued lower-priority task must never block a NEW adhoc task from
  // reaching pending/ -- adhoc is the "drop everything, do this now" lane. This exception
  // only fires when adhoc/ actually has something waiting, so the normal throttle (don't
  // pile up unbounded pending/ entries from the background sources) still applies to
  // everything else.
  const hasAdhocWaiting = fs.existsSync(adhocDir)
    && fs.readdirSync(adhocDir).some((f) => f.endsWith('.json'));

  // Same exception, same reasoning, for research_task (priority 10, also "drop
  // everything" -- see task-sources.js's own registerTaskSource('research_task', ...)):
  // arrival is bounded by how often brain_dump_sort actually classifies a note as
  // requiresResearch, same bounded-arrival argument as adhoc's own exemption above.
  const hasResearchWaiting = fs.existsSync(researchDir)
    && fs.readdirSync(researchDir).some((f) => f.endsWith('.json'));

  // Same exception, same reasoning, for brain_dump_sort (priority 42): confirmed live
  // 2026-07-25 that a sustained background backlog (e.g. the deep_dive rotation across
  // many communities) starves brain_dump_sort indefinitely even though it outranks
  // deep_dive on the priority ladder -- the throttle above never lets getNextTask() run
  // at all while pending/ is non-empty, so priority never gets a chance to matter. Unlike
  // adhoc/deep_dive/project_search, brain_dump_sort's arrival rate is bounded by how often
  // a human actually captures a note, so letting it through here can't create the
  // unbounded-pileup problem this throttle exists to prevent.
  //
  // MUST also check taskIdExistsInQueue the same way nextBrainDumpSortTask() itself does
  // -- confirmed live 2026-08-17, the same class of bug as the needs-clarification
  // exemption above: a captured entry's status only flips to 'sorted' once its
  // brain_dump_sort task is actually APPLIED, not once it's merely queued. With 16 real
  // captured entries each already sitting in queue/pending/ as their own
  // brain-dump-sort-<id> task (drafted or not, none applied yet), this exemption stayed
  // open on every tick even though nextBrainDumpSortTask() itself correctly had nothing
  // left to add -- reopening the FULL getNextTask() ladder and letting arch_import/
  // arch_discovery/observability_review keep generating fresh tasks the whole time
  // pending/ already sat 140+ deep, exactly the symptom the needs-clarification fix
  // above was meant to close off for good.
  const hasBrainDumpWaiting = (() => {
    if (!brainDumpPath) return false;
    try {
      const data = JSON.parse(fs.readFileSync(brainDumpPath, 'utf8'));
      return Array.isArray(data.entries) && data.entries.some(isBrainDumpEntrySortable);
    } catch {
      return false;
    }
  })();

  // Same exception, same reasoning, as adhoc/brain_dump_sort above -- for a held
  // queue/needs-clarification/ task that just came out of a Discuss session (or was never
  // attempted yet): nextPathPrefetchResolveTask() (priority 45) never gets a chance to run
  // at all while pending/drafting/ already has a backlog, no matter how it ranks on the
  // priority ladder, because the throttle above short-circuits before getNextTask() is
  // even called. Confirmed live 2026-08-16: two held tasks sat with
  // suggestionAttempted:false behind a deep arch_import backlog indefinitely. Arrival rate
  // here is bounded by how many tasks are actually sitting in needs-clarification/ waiting
  // on a fresh attempt (a human just discussed one), same bounded-arrival argument that
  // justifies brain_dump_sort's exemption, so this can't create the unbounded-pileup
  // problem the throttle exists to prevent.
  //
  // MUST also check whether a path-prefetch-resolve task for this held item is already
  // in flight (same resolveId/taskIdExistsInQueue check nextPathPrefetchResolveTask()
  // itself uses) -- confirmed live 2026-08-17: without this, the exemption stays open for
  // the entire window between "resolve task queued" and "resolve task actually applied"
  // (suggestionAttempted only flips once applyPathPrefetchResolve() runs, not merely once
  // the task is queued). Every tick in that window re-opens the FULL getNextTask() ladder;
  // nextPathPrefetchResolveTask() itself correctly returns null (nothing new to add, it
  // already queued one), so the ladder falls all the way through to arch_discovery/
  // arch_import (priority 79/80) -- which, unlike path_prefetch_resolve, always has more
  // candidates to give from a large scouted repo. Result: pending/ kept receiving a fresh
  // arch_import task roughly every tick, completely defeating the "don't add more while a
  // backlog exists" throttle, while the 144+ item backlog it was meant to protect never
  // shrank -- two real held tasks stuck for hours were enough to flood the queue
  // indefinitely with unrelated low-priority work.
  // Brain Dump #77: mirrors nextPathPrefetchResolveTask()'s own two-tier eligibility gate
  // (attempted-flags-driven, NOT `suggested` truthiness -- a non-confident suggestion still
  // sets `suggested`, and that's exactly the retry-eligible case). Confirmed live
  // 2026-08-17: the OLD check here (`suggested || suggestionAttempted`) treated every one
  // of this project's real stuck held tasks as "not waiting" (all already have a
  // non-confident `suggested` from their first attempt), so this exemption never reopened
  // the ladder for their automatic high-reasoning retry -- it only worked at all because
  // the real backlog happened to be thin enough for the plain (non-exempted) throttle to
  // stay open on its own.
  const hasHeldClarificationWaiting = (() => {
    const heldDir = path.join(pipelineDir, 'queue', 'needs-clarification');
    let files;
    try {
      files = fs.readdirSync(heldDir).filter((f) => f.endsWith('.json'));
    } catch {
      return false;
    }
    return files.some((f) => {
      try {
        const held = JSON.parse(fs.readFileSync(path.join(heldDir, f), 'utf8'));
        if (!held || !held.needsClarification) return false;
        const nc = held.needsClarification;
        const attempted = !!nc.suggestionAttempted;
        if (attempted && nc.highReasoningAttempted) return false; // both tiers spent -- needs a human, not more generation
        const heldId = held.id || f.replace(/\.json$/, '');
        const attempt = nc.attempt || 1;
        const resolveId = attempted
          ? `path-prefetch-resolve-${heldId}-attempt${attempt}-highreasoning`
          : (attempt > 1 ? `path-prefetch-resolve-${heldId}-attempt${attempt}` : `path-prefetch-resolve-${heldId}`);
        return !taskIdExistsInQueue(resolveId);
      } catch {
        return false;
      }
    });
  })();

  {
    // An exemption lets through ONLY its own source (makeGenerationBlocker, generation-throttle.js); every other source stays under the
    // priority-aware veto while a backlog exists. Before 2026-10-31 any exemption left `blocked` undefined, which opened the whole ladder and let
    // project_search / deep_dive generate on every tick (1,196 identical project_search tasks piled up).
    const throttled = alreadyPending && !hasAdhocWaiting && !hasResearchWaiting && !hasBrainDumpWaiting && !hasHeldClarificationWaiting;
    let blocked;
    if (alreadyPending) {
      const { rankPriorityResolved: rankPriorityOfTask } = require('./rank-priority.js'); // the CLI block above has already run ensureRegistered(), so the leaf (no registry load) is enough
      const inFlightPriorities = inFlightFiles.map((f) => {
        try { return rankPriorityOfTask(JSON.parse(fs.readFileSync(f, 'utf8'))); } catch { return Infinity; }
      });
      const exemptSourceNames = [];
      if (hasAdhocWaiting) exemptSourceNames.push('adhoc');
      if (hasResearchWaiting) exemptSourceNames.push('research_task');
      if (hasBrainDumpWaiting) exemptSourceNames.push('brain_dump_sort');
      if (hasHeldClarificationWaiting) exemptSourceNames.push('path_prefetch_resolve');
      blocked = makeGenerationBlocker({ alreadyPending, exemptSourceNames, inFlightPriorities, laneCount: liveLaneCount(instancesDir) });
    }
    const task = getNextTask({ blocked });
    if (!task && alreadyPending) {
      console.log('pending/ already has work queued, not adding another task');
    } else if (!task) {
      console.log('no eligible task found (all registered sources exhausted or malformed)');
    } else {
      require('./node-generated-lease.js').applyGeneratedLease(task);
      const file = writeTask(task);
      console.log(`queued: ${file}`);
      if (task.source === 'pipeline_self_audit') markPipelineSelfAuditReported(task);
      if (task.source === 'pipeline_forensics') markPipelineForensicsReported(task);
      if (task.source === 'pipeline_debrief') markPipelineDebriefReported(task);
      if (task.source === 'capability_debrief') {
        // Mark the cluster at generation time (a denied/archived report must not regenerate forever); the apply pass refines the verdict.
        try { require('./capability-debrief-bundle.js').markDebriefedByKey(require('./instances-dir.js').sharedInstancesDir(getConfig().pipelineDir), task.promptContext.clusterKey, { verdict: 'queued', taskId: task.id }); } catch (_) { /* best-effort */ }
      }
      if (task.source === 'doc_drift_fix') markDriftFixReported(task);
      if (task.source === 'pipeline_health_audit') markPipelineHealthAuditChecked();
      if (task.source === 'ui_visibility_audit') markUiVisibilityAuditChecked();
      if (task.source === 'staleness_audit') markStalenessAuditReported(task);
      if (task.domain === 'adhoc') {
        try { fs.unlinkSync(path.join(adhocDir, task.id + '.json')); } catch {}
      }
      if (task.domain === 'research') {
        try { fs.unlinkSync(path.join(researchDir, task.id + '.json')); } catch {}
      }
    }
  }
}
