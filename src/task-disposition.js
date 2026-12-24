'use strict';

// Resolves the TERMINAL DISPOSITION of a task that has already been applied -- the one
// thing the pipeline log never recorded. task-history.js's own header already names the
// gap it was created to close ("apply-task.js never touched task.history, so a task
// landing in done/ carried no record that it was ever applied, when, or to what branch");
// this closes the NEXT one: `applied` was the last event in every task's log, so from the
// log alone you could not tell whether a task's code actually reached origin/<main>, is
// still sitting on an unmerged agent/<id> branch, or was applied to a branch that has
// since vanished without ever landing (lost work). That is exactly what an update audit
// needs to answer, so every applied task now gets a definitive closing event.
//
// Terminal stages (appended by task-log-reconcile.js's sweep, by the dashboard merge
// button, and by the coordinator hub):
//   merged         -- the task's code is on origin/<main> (its `Task: <id>` commit trailer,
//                     or a triage-batch `(task <id>)` line, is reachable from origin/<main>)
//   applied-direct -- a directToMain source committed straight to <main> (the apply detail
//                     says so) but no locatable trailer -- treated as shipped
//   filed          -- the apply wrote a candidates-doc / Second Brain note, nothing to merge
//   dismissed      -- a *_review triage verdict correctly dismissed a scanner false positive
//                     (the scanner was wrong; the review did its job). Split out of `noop` so
//                     "the scanner emitted noise, caught" is countable separately from "the
//                     pipeline applied something and produced nothing". Set from the
//                     structured record.reviewDisposition the review source stamps, with a
//                     detail-string regex fallback for older records.
//   noop           -- the apply produced no change and it was NOT a clean false-positive
//                     dismissal: an inconclusive verdict, an empty implement, "no code change"
//   pending-merge  -- an agent/<id> branch exists and is ahead of <main>, not yet merged
//   abandoned      -- applied to a branch that no longer exists and is NOT on <main>: the
//                     work was lost. This is the one an audit must never miss.
//   superseded     -- applied, never merged from its own branch, but the change it proposed
//                     is already live via a LATER or PARALLEL change (a sibling task, a
//                     manual edit, a retired candidate). A human judgement, never inferred
//                     -- the reconcile sweep only respects it, it never assigns it.
//   aged-out       -- a QUEUED task retired unworked because its subject went stale while it waited (a change_review of a commit older than
//                     the source's recency window). Deliberately NOT `abandoned` ("work lost -- the one an audit must never miss"): nothing
//                     was lost, it was retired on purpose. Stamped by expiry-sweep.js; the reconcile sweep only respects it.
//   recorded -- a script-handled task (a lane whose work is a script, not a diff) finished and left its result on the record (task.scriptResult);
//                     nothing to review or merge. Stamped by local-draft.js from a registered script handler (src/script-handler-registry.js).

const { execFileSync } = require('child_process');
const { detectDefaultBranch } = require('./git-runner.js');
const { appendHistoryEvent } = require('./task-history.js');
const { classifyApplyOutcome } = require('./apply-outcome-classifiers.js');
const { lastRemoval } = require('./branch-removal-ledger.js');

const TERMINAL_STAGES = new Set([
  'merged', 'applied-direct', 'filed', 'dismissed', 'noop', 'pending-merge', 'abandoned', 'superseded', 'aged-out', 'recorded',
]);

// Terminal states the reconcile sweep must never re-open. `pending-merge` is deliberately
// absent -- it IS re-checked, in case the branch got merged since.
const STABLE_TERMINAL_STAGES = new Set(
  [...TERMINAL_STAGES].filter((s) => s !== 'pending-merge'),
);

function lastEvent(history) {
  return Array.isArray(history) && history.length ? history[history.length - 1] : null;
}

function lastAppliedEvent(history) {
  if (!Array.isArray(history)) return null;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i] && history[i].stage === 'applied') return history[i];
  }
  return null;
}

// A default git probe -- swappable in tests. Returns stdout (trimmed) or '' on any failure.
//
// maxBuffer (2026-09-14, root-caused live): with no override, execFileSync defaults to
// Node's stock 1MB stdout cap. buildShipContext's own `git log origin/<main>
// --format=%H%x00%B%x00%x00` (full commit BODIES, unbounded history, used to populate
// onMainIds -- the primary "is this task's commit reachable from main" check) had grown
// past that 1MB cap on this repo's real history, throwing ENOBUFS on every single call.
// The bare catch below swallowed it into an indistinguishable '', so onMainIds silently
// stayed EMPTY on every reconcile run -- every task fell through to the branchAhead
// fallback (works only while its throwaway branch still exists) and, once that branch
// was cleaned up post-merge as normal, all the way through to a false `abandoned: branch
// gone, work lost` verdict. Confirmed live: b213c3c3 (a real commit on origin/master,
// correct Task: trailer) was invisible to onMainIds.has() purely because of this.
// 64MB is generous headroom against the repo continuing to grow; the ENOBUFS check below
// keeps a *future* recurrence of the same overflow loud in logs instead of silently
// wrong again, without changing this function's existing "return '' on any failure"
// contract that other call sites (a genuinely missing ref, offline) already depend on.
function realGit(repoRoot, args) {
  try {
    return execFileSync('git', ['-C', repoRoot, ...args], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000, maxBuffer: 64 * 1024 * 1024,
    }).trim();
  } catch (e) {
    if (e && e.code === 'ENOBUFS') {
      console.error(`[task-disposition] git output exceeded maxBuffer (64MB) for "git ${args.join(' ')}" -- disposition resolution is now working from incomplete data. Repo history has likely outgrown this limit; raise it further.`);
    }
    return '';
  }
}

// Build the "what has actually shipped / what branches exist" context ONCE for a whole
// sweep, so resolveDisposition() does zero git subprocesses per record. A per-id
// `git log --grep` over full history, twice per record, is ~10k history walks across a
// 5000-record backfill -- unusable. Instead: one `git log --format=%B` to harvest every
// applied task id reachable from origin/<main> (both apply-commit shapes), and one
// `git for-each-ref` for the agent/<id> branches and how far each is ahead.
function buildShipContext(repoRoot, { git = realGit, mainBranch: mainOverride } = {}) {
  const mainBranch = mainOverride || (repoRoot ? detectDefaultBranch(repoRoot) : 'master');
  const onMainIds = new Map(); // taskId -> short sha of the commit that carries it

  const bodies = git(repoRoot, ['log', `origin/${mainBranch}`, '--format=%H%x00%B%x00%x00']);
  for (const chunk of bodies.split('\x00\x00')) {
    const [sha, body] = chunk.split('\x00');
    if (!sha || !body) continue;
    const short = sha.trim().slice(0, 12);
    for (const m of body.matchAll(/(?:^|\s)Task:\s+(\S+)\s+\(/g)) if (!onMainIds.has(m[1])) onMainIds.set(m[1], short);
    for (const m of body.matchAll(/\(task\s+(\S+?)\)/g)) if (!onMainIds.has(m[1])) onMainIds.set(m[1], short);
  }

  const branchAhead = new Map(); // taskId -> commits the agent/<id> branch is ahead of origin/<main>
  // for-each-ref with an ahead/behind count, one call, both local and remote agent/* refs.
  const refs = git(repoRoot, [
    'for-each-ref', '--format=%(refname:short)%00%(ahead-behind:origin/' + mainBranch + ')',
    'refs/heads/agent/', 'refs/remotes/origin/agent/',
  ]);
  for (const line of refs.split('\n')) {
    const [ref, ab] = line.split('\x00');
    if (!ref) continue;
    const id = ref.replace(/^origin\//, '').replace(/^agent\//, '');
    const ahead = Number((ab || '').trim().split(/\s+/)[0]) || 0;
    // a ref present in both heads/ and remotes/origin/ -- keep the larger ahead count
    branchAhead.set(id, Math.max(branchAhead.get(id) || 0, ahead));
  }

  return { mainBranch, onMainIds, branchAhead };
}

// Fallbacks for the single-record path (e.g. app.py right after a merge) -- one id, so a
// direct git call is fine.
function taskCommitOnMain(git, repoRoot, mainBranch, taskId) {
  for (const needle of [`Task: ${taskId} (`, `(task ${taskId})`]) {
    const sha = git(repoRoot, [
      'log', `origin/${mainBranch}`, '-n', '1', '--fixed-strings', `--grep=${needle}`, '--format=%H',
    ]);
    if (sha) return sha;
  }
  return '';
}

// Does origin have this branch right now? Asks the remote itself (ls-remote --heads), not the
// local refs/remotes/origin copy, which only knows what the last fetch saw. Each output line is
// '<sha>' tab 'refs/heads/<name>', so an exact match on the second column is the test. A git
// call that throws propagates to the caller.
function remoteHasBranch(git, repoRoot, branch) {
  const out = git(repoRoot, ['ls-remote', '--heads', 'origin', branch]);
  return String(out || '').split('\n').some((line) => line.trim().split(/\s+/)[1] === `refs/heads/${branch}`);
}

function branchAheadCount(git, repoRoot, mainBranch, branch) {
  for (const ref of [`origin/${branch}`, branch]) {
    const exists = git(repoRoot, ['rev-parse', '--verify', '--quiet', ref]);
    if (!exists) continue;
    const n = git(repoRoot, ['rev-list', '--count', `origin/${mainBranch}..${ref}`]);
    return { exists: true, ahead: Number(n) || 0 };
  }
  return { exists: false, ahead: 0 };
}

const FILED_RE = /filed under|->\s*\/|→\s*\/|appended|candidate\(s\)|wrote .*\.md/i;
// pipeline_debrief's own apply (2026-09-06): it never touches git at all -- it only moves
// task JSON files under pipelineDir (archiving the window's done/ tasks) and writes brain-
// dump side-finding inbox entries for its Now-What items -- so it can never be picked up by
// the git-commit checks above, and its detail string ("debriefed N task(s); archived M,
// already-moved K; filed J Now-What finding(s) to the brain-dump inbox") doesn't match
// FILED_RE's existing patterns either (it says "finding(s)", not "candidate(s)"). Root-
// caused live: the catch-all at the bottom was swallowing this into a bare 'noop', reading
// exactly like an inconclusive verdict that produced nothing -- misleading for an audit
// trying to gauge whether the automated-debrief pattern is paying off, right as that
// pattern starts mattering (auto-confirm gate now runs debriefs unattended).
const DEBRIEF_ARCHIVED_RE = /^debriefed \d+ task/i;
const DISMISSED_RE = /\bfalse[\s-]?positive\b/i;
const NOOP_RE = /no candidates|no code change|degenerate|false positive|empty implement|no-op|suggested 0|nothing to (apply|do)|skipped/i;

// True when an `applied`-event detail string describes a no-op apply (empty/degenerate
// implement, no candidates, "nothing to apply", a false-positive dismissal) rather than
// real shipped work. The single source of truth for that check -- used by
// resolveDisposition() below, apply-task.js's apply-time noop stamp, and
// debrief-bundle.js's shipped/no-op window split. python/dashboard/app.py's
// _is_real_ship() mirrors the same markers on purpose (see the item-5 JS/PS-drift note).
//
// An `agent/<branch>` detail is never a no-op: a real apply writes its branch name, built from the task TITLE, so a title word such as "degenerated" or "skipped"
// would otherwise match NOOP_RE and stamp shipped work `noop` (2026-10-15: a 10-file, 323-line apply read as a no-op).
const BRANCH_DETAIL_RE = /^agent\//;
function isNoopApplyDetail(detail) {
  const text = String(detail || '');
  if (BRANCH_DETAIL_RE.test(text.trim())) return false;
  // pipeline_debrief's own apply detail is real archival work, never a no-op, even when an
  // embedded error string happens to contain a NOOP_RE word (e.g. "skipped"). Without this,
  // apply-task.js stamped a second `noop` event right after the `applied` one.
  if (DEBRIEF_ARCHIVED_RE.test(text.trim())) return false;
  return NOOP_RE.test(text);
}
const DIRECT_RE = /committed to (?:master|main)|triage batch/i;

// Is the work a task's recorded diff describes already on origin/<main>? Compares the diff's distinctive ADDED lines (>= 20 chars trimmed) against the
// current content of the same files on <main>. Deliberately conservative: it needs >= MIN_LINES such lines and >= 90% of them present, and a diff that
// is not a unified diff with `+++ b/<path>` headers, or a file <main> no longer has (moved / deleted since), simply gives no verdict -- the caller then
// keeps its old, harsher reading. Returns { present, checked, files } or null.
const MIN_LANDED_LINES = 5;
const LANDED_FRACTION = 0.9;
// How much of a recorded diff's distinctive added lines is present at `ref` (a branch name; the lookup is origin/<ref>)? -> { present, checked, files } or
// null when the diff has no parseable files / no lines worth checking. No thresholds: diffAlreadyOnMain applies the "landed" one, the stacked-sibling
// check below the "clearly absent" one.
function diffPresence(git, repoRoot, ref, rawDiff) {
  if (!repoRoot || typeof rawDiff !== 'string' || !rawDiff) return null;
  const byFile = new Map();
  let file = null;
  for (const line of rawDiff.split('\n')) {
    const h = /^\+\+\+ b\/(.+)$/.exec(line);
    if (h) { file = h[1].trim(); if (!byFile.has(file)) byFile.set(file, []); continue; }
    if (!file || !line.startsWith('+') || line.startsWith('+++')) continue;
    const t = line.slice(1).trim();
    if (t.length >= 20) byFile.get(file).push(t);
  }
  let present = 0; let checked = 0; let files = 0;
  for (const [f, added] of byFile) {
    if (!added.length) continue;
    const content = git(repoRoot, ['show', `origin/${ref}:${f}`]);
    if (!content) continue; // gone / moved since: no evidence either way for this file
    const have = new Set(content.split('\n').map((l) => l.trim()));
    files += 1;
    for (const t of added) { checked += 1; if (have.has(t)) present += 1; }
  }
  return checked > 0 ? { present, checked, files } : null;
}

function diffAlreadyOnMain(git, repoRoot, mainBranch, rawDiff) {
  const p = diffPresence(git, repoRoot, mainBranch, rawDiff);
  return p && p.checked >= MIN_LANDED_LINES && p.present / p.checked >= LANDED_FRACTION ? p : null;
}

// A stacked sibling's branch exists and is ahead of <main>, but is THIS task's change still on it? (2026-10-08: a requeue of another hub child deleted the
// shared branch; the redraft recreated the same name with only its own commit, and the lost sibling still read `pending-merge`.) Definitive when the task's
// `Task: <id> (` trailer is among the branch's own commits. Otherwise the recorded diff's distinctive lines decide, and only a CLEAR absence counts (< LOST
// fraction of >= MIN_LANDED_LINES lines): a later sibling may legitimately have rewritten a line, and a diff too small to judge gives no verdict. null =
// "carried or cannot tell"; { onMain } = the change is absent from the branch; the caller decides what that means.
const LOST_FRACTION = 0.5;
function stackedSiblingLost(git, repoRoot, mainBranch, branch, record) {
  if (!record || !record.stacked || !record.stacked.branch || !repoRoot || typeof record.rawDiff !== 'string' || !record.rawDiff) return null;
  const trailers = git(repoRoot, ['log', `origin/${mainBranch}..origin/${branch}`, '--format=%B']);
  if (!trailers) return null; // could not read the branch's commits: never invent a loss
  if (trailers.includes(`Task: ${record.id} (`) || trailers.includes(`(task ${record.id})`)) return null;
  const p = diffPresence(git, repoRoot, branch, record.rawDiff);
  if (!p || p.checked < MIN_LANDED_LINES || p.present / p.checked >= LOST_FRACTION) return null;
  return { present: p.present, checked: p.checked, onMain: diffAlreadyOnMain(git, repoRoot, mainBranch, record.rawDiff) };
}

// record -> { stage, detail } to append, or null when there is nothing to do (the task
// was never applied, or it already carries a terminal event).
//
// Pass a `ctx` from buildShipContext() to resolve a whole sweep with zero per-record git
// calls (the fast path). Without it, falls back to a direct git probe per id (fine for a
// single record, e.g. from the dashboard right after a merge).
function resolveDisposition(record, { repoRoot, git = realGit, mainBranch: mainOverride, ctx, allowReopenFrom, pipelineDir } = {}) {
  if (!record || typeof record !== 'object') return null;
  const history = record.history;
  const applied = lastAppliedEvent(history);
  if (!applied) return null; // never applied -- blocked/needs-clarification in done, not this sweep's job

  const tail = lastEvent(history);
  if (tail && STABLE_TERMINAL_STAGES.has(tail.stage)
      && !(allowReopenFrom && allowReopenFrom.has(tail.stage))) {
    return null; // already closed (unless the caller explicitly asked to re-resolve this stage)
  }
  // A 'pending-merge' tail IS re-resolved (the branch may have been merged since).

  const detail = String(applied.detail || '').trim();
  const taskId = record.id || '';
  const mainBranch = (ctx && ctx.mainBranch) || mainOverride || (repoRoot ? detectDefaultBranch(repoRoot) : 'master');

  // 0. Structured triage outcome, stamped by a *_review source's apply(). The authoritative
  //    signal -- a dismissed review never has code on <main>, so this wins over every git
  //    check below. `genuine` deliberately falls through (a candidate was filed; it becomes
  //    `merged`/`filed`/`applied-direct` by the normal path, and can still ship later).
  const rd = String(record.reviewDisposition || '').trim();
  if (rd === 'dismissed') {
    return { stage: 'dismissed', detail: `review dismissed a scanner false positive${detail ? `: ${detail}` : ''}`.slice(0, 200) };
  }
  if (rd === 'inconclusive') {
    return { stage: 'noop', detail: `review reached a verdict but produced nothing: ${detail || '(no detail)'}`.slice(0, 200) };
  }

  // 1. Definitively on origin/<main>?
  if (taskId) {
    const sha = ctx
      ? (ctx.onMainIds.get(taskId) || '')
      : (repoRoot ? taskCommitOnMain(git, repoRoot, mainBranch, taskId) : '');
    if (sha) {
      return { stage: 'merged', detail: `on origin/${mainBranch} @ ${sha.slice(0, 12)} (commit-trailer)` };
    }
  }

  // 2. directToMain source that says it committed straight to main, trailer not locatable
  //    (batch commit older than the current message format, or origin not fetched).
  if (DIRECT_RE.test(detail)) {
    return { stage: 'applied-direct', detail: `directToMain apply: ${detail}`.slice(0, 200) };
  }

  // 3. An agent/<id> branch still around? A stacked file-decompose sub-task (see
  //    file-decompose-to-hub.js) shares ONE branch across its whole move sequence --
  //    record.stacked.branch, e.g. "agent/decompose-<plan-slug>" -- NOT agent/<own id>.
  //    2026-09-08, root-caused live: this fell straight through to the 'abandoned'
  //    verdict below for a real, still-open, reviewed stacked sub-task, because
  //    buildShipContext's branchAhead map is keyed by the REAL branch name (shared
  //    across the whole stack), which never matches an individual sub-task's own id --
  //    `ctx.branchAhead.has(taskId)` was structurally guaranteed false for every stacked
  //    sub-task that ever existed, not just this one. Prefer the real branch name when
  //    the record carries one; fall back to agent/<taskId> for a normal (non-stacked)
  //    apply, unchanged from before.
  if (taskId) {
    // A gated triage-batch task shares ONE rolling branch (agent/triage-queue), named in its apply
    // note -- not agent/<own id>. Same shape as the stacked case above.
    const detailBranch = (detail.match(/\bagent\/[A-Za-z0-9._\/-]+/) || [])[0];
    const realBranch = (record.stacked && record.stacked.branch) || detailBranch;
    const branchKey = realBranch ? realBranch.replace(/^agent\//, '') : taskId;
    const branchLabel = realBranch || `agent/${taskId}`;
    let exists = false;
    let ahead = 0;
    if (ctx) {
      exists = ctx.branchAhead.has(branchKey);
      ahead = ctx.branchAhead.get(branchKey) || 0;
    } else if (repoRoot) {
      ({ exists, ahead } = branchAheadCount(git, repoRoot, mainBranch, branchLabel));
    }
    if (exists && ahead > 0) {
      const lost = realBranch && record.stacked ? stackedSiblingLost(git, repoRoot, mainBranch, realBranch.replace(/^origin\//, ''), record) : null;
      if (lost && lost.onMain) {
        return { stage: 'superseded', detail: `${branchLabel} exists but no longer carries this task's change; ${lost.onMain.present} of ${lost.onMain.checked} distinctive added lines are already on ${mainBranch}` };
      }
      if (lost) {
        return { stage: 'abandoned', detail: `${branchLabel} exists but carries none of this task's change (${lost.present} of ${lost.checked} distinctive added lines present): its commit was lost from the shared branch, and it is not on ${mainBranch}` };
      }
      return { stage: 'pending-merge', detail: `${branchLabel} is ${ahead} commit(s) ahead of ${mainBranch}, not merged` };
    }
    if (exists && ahead === 0) {
      return { stage: 'merged', detail: `${branchLabel} fully contained in ${mainBranch} (branch not ahead)` };
    }
  }

  // 4. The apply wrote a doc / note -- nothing to merge.
  if (FILED_RE.test(detail)) {
    return { stage: 'filed', detail: `apply wrote a doc/note: ${detail}`.slice(0, 200) };
  }

  // 4a. pipeline_debrief's own apply -- see DEBRIEF_ARCHIVED_RE above. Archiving a window
  //     of done/ tasks and filing Now-What findings is real terminal work, not a no-op.
  if (DEBRIEF_ARCHIVED_RE.test(detail)) {
    return { stage: 'filed', detail: `debrief archived its window + filed its findings: ${detail}`.slice(0, 200) };
  }

  // 4b. Records with no structured reviewDisposition (older plugin build, or a historical
  //     backfill): a *_review whose verdict text reads "FALSE POSITIVE" is a clean dismissal,
  //     not a bare no-op. For these records the verdict lives in implementResponse/
  //     planResponse, not the apply detail (which is a generic "no candidates ..."). Gated to
  //     triage-review sources so a stray "not a false positive" in some adhoc diff can't trip
  //     it. Must run BEFORE NOOP_RE -- NOOP_RE also matches "false positive".
  const isReviewSource = /_review(_digest)?$/.test(String(record.source || ''));
  if (isReviewSource) {
    const verdictText = `${detail}\n${record.implementResponse || ''}\n${record.planResponse || record.lastGoodPlan || ''}`;
    if (DISMISSED_RE.test(verdictText)) {
      return { stage: 'dismissed', detail: `${record.source} verdict: false-positive dismissal`.slice(0, 200) };
    }
  }

  // 5. The apply was an explicit no-op verdict.
  if (isNoopApplyDetail(detail)) {
    // "verdict", not "apply": noop is a triage/verdict outcome, not a change application. Records written before 2026-10-01 say "no-op apply"; nothing matches on the text.
    return { stage: 'noop', detail: `no-op verdict: ${detail}`.slice(0, 200) };
  }

  // 6. The apply detail names an agent/<id> branch, but it is gone AND not on <main>:
  //    the work was lost. The loud one.
  //    Two facts soften the bare verdict (2026-09-21, throughput analysis: 20 tasks read "work lost", and of five checked by content three had their whole
  //    diff on master already): (a) the task's own recorded diff may already be on <main> -- landed another way (a sibling task, a re-do, a squash merge
  //    with no trailer) -- which is `superseded`, not lost; (b) branch-removal-ledger.js may know why the branch was deleted.
  if (BRANCH_DETAIL_RE.test(detail)) {
    const landed = diffAlreadyOnMain(git, repoRoot, mainBranch, record.rawDiff);
    if (landed) {
      return {
        stage: 'superseded',
        detail: `applied to ${detail} -- branch gone, but ${landed.present} of ${landed.checked} distinctive added lines (${landed.files} file(s)) are already on ${mainBranch}: the work landed another way`.slice(0, 240),
      };
    }
    // A stacked sub-task's branch is the SHARED one on record.stacked.branch, which may differ from the branch its apply detail names (same resolution as step 3): try both.
    const removal = pipelineDir
      ? [record.stacked && record.stacked.branch, detail.split(/\s/)[0]].filter(Boolean).map((b) => lastRemoval(pipelineDir, b)).find(Boolean) || null
      : null;
    const why = removal
      ? `removed ${String(removal.at || '').slice(0, 10)} by ${removal.actor || 'unknown'} (${removal.cause}${removal.detail ? `: ${removal.detail}` : ''})`
      : 'no removal recorded -- deleted outside the pipeline';
    // 6b. Not in the local view is not proof of loss: refs/remotes/origin only moves on fetch, so a
    //     branch pushed moments ago looks gone here (2026-12-24: six records were stamped abandoned
    //     14-26s after applied while their branch was on origin). Ask the remote once, right before
    //     the verdict. Needs a repoRoot to ask; a ctx-only call has no repo, so it asks nothing.
    if (repoRoot) {
      const branchName = detail.split(/\s/)[0];
      let onOrigin;
      try {
        onOrigin = remoteHasBranch(git, repoRoot, branchName);
      } catch (e) {
        console.error(`[task-disposition] ls-remote origin ${branchName} failed for ${taskId} -- no terminal stage this pass, will retry on the next sweep: ${e && e.message ? e.message : e}`);
        return null;
      }
      if (onOrigin) {
        return { stage: 'pending-merge', detail: `applied to ${detail} -- not in the local view, but ls-remote shows it on origin (pushed after the last fetch)`.slice(0, 240) };
      }
    }
    return { stage: 'abandoned', detail: `applied to ${detail} -- branch gone, not on ${mainBranch}: work lost; ${why}`.slice(0, 320) };
  }

  // 7. Unclassifiable apply outcome from a non-branch source -- delegate to the
  //    apply-outcome classifier, record a 'apply' history event, then return the
  //    classified terminal stage.
  const classified = classifyApplyOutcome({ task: record, detail, taskId, mainBranch, shipCtx: ctx, applied });
  appendHistoryEvent(record, 'apply', classified.detail);
  return { stage: classified.stage, detail: classified.detail };
}

module.exports = { diffPresence, stackedSiblingLost, diffAlreadyOnMain, resolveDisposition, buildShipContext, TERMINAL_STAGES, STABLE_TERMINAL_STAGES, lastAppliedEvent, taskCommitOnMain, isNoopApplyDetail, realGit };
