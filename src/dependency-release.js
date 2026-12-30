'use strict';

// The ONE rule for "is this dependency finished" (2026-12-13; before this the lanes, pool-projects and the dashboard each had a hand copy and they
// disagreed on real records). It only READS: nothing here writes, moves or stamps a record. task-sources.js isDependencySatisfied (the lane claim)
// calls it and adds its own mergedAt stamp for the commit-trailer case; every other reader calls dependencyReleased, or the CLI below from Python.
//
//   require('<agent-manager>/src/dependency-release.js').dependencyReleased(pipelineDir, depId, { repoRoot, cache }) -> boolean
//   (cache: optional, a new Map() per pass over many records; never keep it across passes)
//   node src/dependency-release.js <pipelineDir> [--repo <repoRoot>] [<depId> ...]   -> {"<depId>": true|false, ...}
//
// repoRoot is the checkout whose origin/<main> is searched for the dependency's `Task: <id> (` commit trailer (a hand merge that stamped nothing).
// Left out, it is the repoRoot projects.json registers for pipelineDir; null switches that check off. A task source may override what a finished
// record looks like (dependencyRelease.releaseSignals); only the lane claim has the source registry and passes that override in. No source
// registers a different one today.
//
// The stacked rule here is the lanes': a stacked record in done/ releases ANY dependent, not only a piece of the same stacked branch.
//
// Node built-ins and leaf modules only: it is loaded by the bash-called pool-projects CLI and by other repos.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { isSilentNoop } = require('./silent-noop.js'); // a noop that built nothing never releases dependents (shared with hub-priority.js)

// Terminal dispositions meaning "no code is EVER coming from this specific task record,
// but the underlying need is considered resolved" -- 2026-09-19, [[ghost-in-the-machine]]
// incident (concept-ghost-in-the-machine-0dbeea): before this, the ONLY two signals the
// rule recognized were `mergedAt` and `stacked.branch` -- so a dependency resolved through
// ANY other real terminal path (a human manually marking a stuck needs-clarification task
// done, a review dismissing a false positive, an apply concluding no change was needed)
// left every dependent waiting for a merge that would never happen. Confirmed live: two
// real tasks sat completely untouched for 6-9 days this way -- the dashboard's "mark as
// done" action (routes/task.py) moved the file to done/ without ever stamping a real
// terminalDisposition, so nothing downstream could tell "genuinely resolved" apart from
// "still blocked". Same reasoning hub-priority.js's SIBLING_RESOLVED_STATUSES already
// applies to hub sibling sequencing, applied here to the identical class of deadlock on a
// dependsOn edge instead.
const NO_CODE_COMING_DISPOSITIONS = new Set(['noop', 'dismissed', 'filed', 'abandoned', 'superseded', 'aged-out', 'recorded']);

// A done record that claims to be a noop for an implemented adhoc draft, but carries no branch,
// no mergedAt and no diff. Nothing ever landed, so it must not release dependents. Without this
// guard the 'noop' disposition in NO_CODE_COMING_DISPOSITIONS released them anyway.
// 2026-12-06: widened to every silent noop (src/silent-noop.js): any adhoc resolution except
// 'no-changes-needed' (null, 'implemented', 'needs-human-decision'), so a blocked or unbuilt draft
// that apply closed as 'no diff' never releases dependents.
function isEmptyImplementedNoop(record) {
  return isSilentNoop(record);
}

// An 'abandoned' mark on a record whose history shows its code WAS applied to a branch, with no mergedAt and no later 'branch-verdict' whose
// detail says discard, is a wrong mark (2026-12-24: step 1 of a chain released four dependents while its code was still an unmerged branch).
// Such a record does not release. A shared-hub piece (stacked.branch) is exempt here, so it keeps releasing its dependents as before.
function appliedThenAbandonedWithoutDiscard(record) {
  if (!record || record.terminalDisposition !== 'abandoned' || record.mergedAt) return false;
  if (record.stacked && record.stacked.branch) return false;
  const history = Array.isArray(record.history) ? record.history : [];
  let lastApplied = -1;
  history.forEach((entry, i) => { if (entry && entry.stage === 'applied') lastApplied = i; });
  if (lastApplied === -1) return false;
  const discarded = history.some((entry, i) => i > lastApplied && entry && entry.stage === 'branch-verdict' && typeof entry.detail === 'string' && /discard/i.test(entry.detail));
  return !discarded;
}

// A step of a shared-branch chain that was archived and never applied put nothing on that branch, so it releases nothing
// (2026-12-30: HUB0008-01 was archived unbuilt and its tests step was built against a module that did not exist).
function archivedUnbuilt(record) {
  const stages = Array.isArray(record.history) ? record.history.map((h) => h && h.stage) : [];
  return stages.includes('archived') && !stages.includes('applied');
}

function defaultReleaseSignals(record) {
  // 'applied-direct' commits straight to main (directToMain sources) -- the code is
  // already there just as surely as a 'merged' mergedAt stamp says it is.
  if (record && (record.mergedAt || record.terminalDisposition === 'applied-direct')) return true;
  if (isEmptyImplementedNoop(record)) return false;
  if (appliedThenAbandonedWithoutDiscard(record)) return false;
  if (record && NO_CODE_COMING_DISPOSITIONS.has(record.terminalDisposition)) return true;
  // Stacked file-decompose child (file-decompose-to-hub.js `mode: 'stacked'`): the whole
  // stack commits onto ONE shared branch and merges to main as a single unit later, so a
  // per-step merge to main is NEVER the release signal for the next step. Reaching
  // queue/done/ means this move's diff is committed on the shared branch -- that IS "the
  // previous step is done", which is all the next step waits on.
  if (record && record.stacked && record.stacked.branch && !archivedUnbuilt(record)) return true;
  return false;
}

// A NESTED hub (a piece that was itself decomposed) keeps its record in queue/coordinating/ until the whole stacked branch merges, so it never reaches
// done/ and the done/ lookups can never find it (2026-10-23, chat plugin HUB0003: piece 1 became sub-hub HUB0004 with all three pieces built on the shared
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

// The merged adhoc-redo-* records of queue/done (incl. _archived, _archived_no_action), in scan order. Only files whose names start
// with 'adhoc-redo-' are read; a replaces-only record with a different filename is not found (no replaces index exists in the repo).
function mergedRedoRecords(pipelineDir) {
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

  const out = [];
  for (const dir of candidates) {
    let files;
    try { files = fs.readdirSync(dir); } catch { continue; }
    for (const file of files) {
      if (!file.startsWith('adhoc-redo-')) continue;
      let data;
      try { data = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')); } catch { continue; }
      if (!data || typeof data !== 'object') continue;
      if (!data.mergedAt) continue; // must be merged to release a dependency
      out.push({ file, data });
    }
  }
  return out;
}

// Keeps a value for one pass when the caller gave a cache (a Map); without one every call reads afresh.
function once(cache, key, build) {
  if (!cache) return build();
  if (!cache.has(key)) cache.set(key, build());
  return cache.get(key);
}

// The first merged redo record that replaces the given dependency: {replacementId, matchedBy} or null.
function findMergedReplacement(pipelineDir, depId, cache) {
  for (const { file, data } of once(cache, `redo\n${pipelineDir}`, () => mergedRedoRecords(pipelineDir))) {
    const raisedFrom = data.promptContext && data.promptContext.raisedFrom;
    if (raisedFromNamesDep(raisedFrom, depId)) {
      return { replacementId: data.id || file.replace(/\.json$/, ''), matchedBy: 'raisedFrom' };
    }
    if (Array.isArray(data.replaces) && data.replaces.includes(depId)) {
      return { replacementId: data.id || file.replace(/\.json$/, ''), matchedBy: 'replaces' };
    }
  }
  return null;
}

// The dependency's own record files: done/, _archived_no_action/, then the daily archive's months, newest first.
// Without the months the rule never saw a predecessor the daily done-archive pass had moved (2026-11-09: 12 adhoc
// tasks in queue/adhoc/ were stuck forever).
function ownRecordFiles(pipelineDir, depId) {
  const candidates = [
    path.join(pipelineDir, 'queue', 'done', `${depId}.json`),
    path.join(pipelineDir, 'queue', 'done', '_archived_no_action', `${depId}.json`),
  ];
  const archivedDir = path.join(pipelineDir, 'queue', 'done', '_archived');
  try {
    const months = fs.readdirSync(archivedDir).filter((entry) => {
      try { return fs.statSync(path.join(archivedDir, entry)).isDirectory(); } catch { return false; }
    }).sort().reverse();
    for (const month of months) {
      const candidate = path.join(archivedDir, month, `${depId}.json`);
      if (fs.existsSync(candidate)) candidates.push(candidate);
    }
  } catch { /* no _archived directory -- adds nothing, fail silently */ }
  return candidates;
}

// Process-lifetime memo of the positive answers only: a dep that's on main stays on main; one that isn't is asked again.
const _onMainMemo = new Set();

function depWorkIsOnMainBranch(repoRoot, depId) {
  const key = `${repoRoot}\n${depId}`;
  if (_onMainMemo.has(key)) return true;
  let onMain = false;
  try {
    const mainBranch = require('./git-runner.js').detectDefaultBranch(repoRoot);   // loaded here only: the bash-called CLIs stay light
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
  if (onMain) _onMainMemo.add(key);
  return onMain;
}

// In a pass over many records the trailers of origin/<main> are read once for all of them (one git call instead of one per dependency:
// 45 calls, 1.3 s, on the 2026-12-13 adhoc list). A single ask greps for its one id.
function mainTrailerIds(repoRoot) {
  try {
    const mainBranch = require('./git-runner.js').detectDefaultBranch(repoRoot);
    const log = execFileSync('git', ['-C', repoRoot, 'log', `origin/${mainBranch}`, '--fixed-strings', '--grep=Task: ', '--format=%B'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000, maxBuffer: Infinity });
    return new Set(Array.from(log.matchAll(/Task: (\S+) \(/g), (m) => m[1]));
  } catch {
    return new Set(); // no repoRoot, git missing, origin ref not fetched -- treat as unsatisfied
  }
}

function registeredRepoRoot(pipelineDir) {
  try {
    const file = process.env.AGENT_MANAGER_PROJECTS_PATH || path.join(__dirname, '..', 'projects.json');
    const wanted = path.resolve(pipelineDir);
    const entry = JSON.parse(fs.readFileSync(file, 'utf8')).find((e) => e && e.repoRoot && e.pipelineDir && path.resolve(e.pipelineDir) === wanted);
    return entry ? entry.repoRoot : null;
  } catch { return null; }
}

// -> { released, via }: via is 'blank' | 'nested-hub' | 'record' | 'replacement' | 'trailer', or null when not released.
// For 'trailer' it also carries the dependency's done record ({ file, record }), which the lane claim stamps.
// `repoRoot` may be a function; it is called only if the answer comes down to the commit trailer.
// `cache`: a Map a reader that asks about many dependencies at once passes for that one pass, so the redo records are read and git is asked once.
function dependencyState(pipelineDir, depId, { repoRoot, releaseSignals = defaultReleaseSignals, cache } = {}) {
  const trimmed = String(depId || '').trim();
  if (!trimmed) return { released: true, via: 'blank' }; // a blank/malformed entry blocks nothing -- not this rule's job to validate authoring mistakes
  if (nestedHubBuilt(pipelineDir, trimmed)) return { released: true, via: 'nested-hub' };
  const candidates = ownRecordFiles(pipelineDir, trimmed);
  for (const candidate of candidates) {
    try {
      const data = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      if (releaseSignals(data)) return { released: true, via: 'record' };
    } catch {
      // not found here, or unparseable -- try the next candidate location / fall through
    }
  }

  // Replacement-based release: a merged adhoc-redo-* task may have replaced the dependency
  // without ever being its own done record.
  if (findMergedReplacement(pipelineDir, trimmed, cache)) return { released: true, via: 'replacement' };

  // `mergedAt` isn't stamped -- but the dependency's task record IS in done/, and the work
  // may still be on origin/<mainBranch> from a hand-merge that bypassed the dashboard's
  // stamp. Only when the done record exists -- a dep still mid-pipeline has no business
  // being probed by git.
  let root = typeof repoRoot === 'function' ? repoRoot() : repoRoot;
  if (root === undefined) root = registeredRepoRoot(pipelineDir);
  if (root) {
    for (const candidate of candidates) {
      let data;
      try { data = JSON.parse(fs.readFileSync(candidate, 'utf8')); } catch { continue; }
      if (!data) continue;
      const onMain = cache ? once(cache, `trailers\n${root}`, () => mainTrailerIds(root)).has(trimmed) : depWorkIsOnMainBranch(root, trimmed);
      if (!onMain) break;
      return { released: true, via: 'trailer', file: candidate, record: data };
    }
  }
  return { released: false, via: null };
}

function dependencyReleased(pipelineDir, depId, options) {
  return dependencyState(pipelineDir, depId, options).released;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const pipelineDir = args.shift();
  let repoRoot;
  if (args[0] === '--repo') repoRoot = args.splice(0, 2)[1];
  if (!pipelineDir) {
    console.error('usage: dependency-release.js <pipelineDir> [--repo <repoRoot>] [<depId> ...]');
    process.exit(2);
  }
  const cache = new Map();
  console.log(JSON.stringify(Object.fromEntries(args.map((id) => [id, dependencyReleased(pipelineDir, id, { repoRoot, cache })]))));
}

module.exports = { dependencyReleased, dependencyState, defaultReleaseSignals, isEmptyImplementedNoop, findMergedReplacement, NO_CODE_COMING_DISPOSITIONS };
