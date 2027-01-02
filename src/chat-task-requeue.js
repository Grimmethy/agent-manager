'use strict';

// Chat's four task-unstick primitives (2026-09-15, Grimmethy: "The chat's job is to
// interact with the user to help get these blocked tasks unstuck. If it can't do that
// it won't be able to properly do its job."). Node-side ports of the four existing
// human-facing Flask routes in python/dashboard/routes/task.py -- same reasoning
// task-anywhere.js's own header already gives for why this is a duplicate Node
// implementation rather than a subprocess shell-out: local-tool-client.js's tool
// handlers run in-process (no HTTP hop), and this is stable, simple, fixed-order
// directory-move logic with low drift risk, not business logic worth cross-language
// sharing effort for.
//
// Every exported function returns { ok: true, ... } or { ok: false, error, ... } --
// NEVER throws for an expected failure (task not found, already moved, dest collision,
// invalid input). Chat's tool handler hands this straight back as the tool result, and
// a conversational agent needs a clean, relayable message, not a stack trace.
//
// Field lists/history-entry shapes below are copied byte-for-byte from the Python
// routes they mirror (cited per function) so behavior is identical regardless of
// whether a human clicked a dashboard button or Chat called the tool -- including two
// real asymmetries in the originals (resolve/ appends no history entry; the done/
// history entry uses a `status` key where every other one uses `stage`) that are
// replicated deliberately, not "fixed" here.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { classifyRequeue } = require('./requeue-attribution.js');
const { recordBranchRemoval } = require('./branch-removal-ledger.js');
const { liveSiblingsOnBranch } = require('./lib/shared-branch.js');
const { findTaskAnywhere } = require('./task-anywhere.js');
const { isReviewRejection } = require('./lib/reject-retry-check.js');
const { isLeafTask } = require('./lib/task-leaf.js');
const { stampTaskShape, shapeBlocksDecompose } = require('./task-shape.js');
const { captureBranchState, writeKeepRef } = require('./requeue-keep.js');
const { attemptFingerprint } = require('./attempt-blocker.js');
const { blockerMessage } = require('./failure-signature.js');
const { logPipelineEvent } = require('./pipeline-history.js');

function readJsonSafe(fullPath) {
  try {
    return JSON.parse(fs.readFileSync(fullPath, 'utf8'));
  } catch {
    return null;
  }
}

// Scoped, single-directory lookup returning the actual file PATH (not parsed content --
// every caller here needs to write/rename the file, unlike task-anywhere.js's
// findTaskAnywhere, which is read-only and searches broadly across every state).
function findAt(pipelineDir, state, taskId) {
  const p = path.join(pipelineDir, 'queue', state, `${taskId}.json`);
  const data = readJsonSafe(p);
  return data ? { path: p, data } : null;
}

// Same dated-month-bucket scan as task-anywhere.js's findTaskAnywhere and
// python/dashboard/routes/task.py's api_task_requeue -- 'archived' is a pseudo-state,
// not a real queue/ directory name: done/_archived_no_action/ first, then
// done/_archived/<YYYY-MM>/ (any month).
function findArchived(pipelineDir, taskId) {
  const noAction = findAt(pipelineDir, path.join('done', '_archived_no_action'), taskId);
  if (noAction) return noAction;
  const archivedRoot = path.join(pipelineDir, 'queue', 'done', '_archived');
  let months = [];
  try {
    months = fs.readdirSync(archivedRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory()).map((e) => e.name);
  } catch { /* no archive at all yet -- not found */ }
  for (const month of months) {
    const found = findAt(pipelineDir, path.join('done', '_archived', month), taskId);
    if (found) return found;
  }
  return null;
}

function notFoundError(taskId, expectedState) {
  return {
    ok: false,
    error: `Task '${taskId}' isn't in ${expectedState}/ right now -- it may have already `
      + 'been resolved, or the id is wrong. Use read_task to check its current state.',
  };
}

function collisionError(taskId, destState) {
  return {
    ok: false,
    error: `Task '${taskId}' already has a task in ${destState}/ -- it may have already `
      + 'been requeued. Use read_task to check its current state.',
  };
}

function nowIso() {
  return new Date().toISOString();
}

function writeAndUnlink(destPath, data, srcPath) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, JSON.stringify(data, null, 2), 'utf8');
  fs.unlinkSync(srcPath);
}

// classifyRequeue's own fallback-model path is skipped here for the same reason
// python/dashboard/requeue_attribution_client.py's Flask-subprocess CLI path already
// skips it (see requeue-attribution.js's own header on skipFallbackModel): Chat's whole
// turn already holds the GPU's 'interactive' priority marker for its entire run (see
// runPlanWithTools' turnLock/CHAT_IS_INTERACTIVE) -- a second, nested model call from
// inside a tool handler mid-turn is exactly the GPU contention this flag exists to
// avoid, not a hypothetical.
async function classifyBestEffort(task, opts) {
  try {
    await classifyRequeue(task, { ...opts, requeueWriter: 'chat-tool-client', actor: 'agent-session', skipFallbackModel: true });
  } catch {
    // best-effort, same contract every other classifyRequeue call site in this
    // codebase already holds itself to -- telemetry must never break the real move.
  }
}

// Pure: the LAST `Files:` (or `CORRECTED Files:`) line of an answer/requeue feedback replaces the FIRST `Files:` line of the task text (the one the guards read). Returns
// { rawText, replaced: { old, new } | null }. An answer with no `Files:` line, or a task with no earlier one, changes nothing.
function replaceFilesLine(rawText, answer) {
  const text = String(rawText || '');
  const answers = [...String(answer || '').matchAll(/^(?:CORRECTED )?Files:[ \t]*(\S.*)$/gim)];
  if (!answers.length) return { rawText: text, replaced: null };
  const next = answers[answers.length - 1][1].trim();
  const earlier = /^(?:CORRECTED )?Files:[ \t]*(\S.*)$/im.exec(text);
  if (!earlier) return { rawText: text, replaced: null };
  const old = earlier[1].trim();
  if (old === next) return { rawText: text, replaced: null };
  return {
    rawText: text.slice(0, earlier.index) + `Files: ${next}` + text.slice(earlier.index + earlier[0].length),
    replaced: { old, new: next },
  };
}

// What a chat's answer is good for, said in the label itself. The owner's matters come from owner-categories.json (the same words as the Python writer, clarification_text.py).
// An unreadable list gives no line: the label then says only that the answer is not the owner's approval.
const OWNER_CATEGORIES_FILE = path.join(__dirname, 'owner-categories.json');
function answerReachLine(file = OWNER_CATEGORIES_FILE) {
  let names;
  try {
    names = JSON.parse(fs.readFileSync(file, 'utf8')).join(', ');
  } catch (err) {
    console.error(`[chat-task-requeue] owner categories unreadable, label left short: ${err.message}`);
    return '';
  }
  return 'What this answer is good for: a technical answer (scope inside the same repo, file list, design, wording, test form) is part of the request, and where it differs from the older text the answer counts. '
    + `It is not enough for these owner matters: ${names}. For those, park the task for the owner.\n`;
}

// Mirrors api_task_answer_clarification, python/dashboard/routes/task.py:406-454.
async function answerNeedsClarification(pipelineDir, taskId, answer) {
  if (typeof taskId !== 'string' || !taskId.trim()) {
    return { ok: false, error: 'taskId is required' };
  }
  const trimmed = typeof answer === 'string' ? answer.trim() : '';
  if (!trimmed) {
    return { ok: false, error: 'answer is required and must be non-empty' };
  }
  const found = findAt(pipelineDir, 'needs-clarification', taskId);
  if (!found) return notFoundError(taskId, 'needs-clarification');
  const { path: srcPath, data } = found;

  data.promptContext = data.promptContext || {};
  // 2026-10-30 (HUB0088-02 was blocked six times on a stale `Files:` line): a `Files:` line in the answer REPLACES the task's earlier one,
  // because extractDeclaredFiles (adhoc-diff-sanity.js) reads only the FIRST `Files:` line and every guard trusts it.
  const swapped = replaceFilesLine(data.promptContext.rawText || '', trimmed);
  const prior = swapped.rawText;
  data.promptContext.rawText = prior
    + `\n\nANSWER FROM A CHAT (the chat panel, ${nowIso()}; it settles the technical question it answers and is not the owner's approval):\n${answerReachLine()}${trimmed.replace(/HUMAN\s+DESIGN\s+DECISION/gi, 'human-design-decision').replace(/OWNER\s+YES/gi, 'owner-yes')}\n`
    + 'This answer resolves the open question(s) above -- implement against it directly rather than re-asking for clarification.';
  delete data.needsClarification;
  data.history = data.history || [];
  if (swapped.replaced) {
    data.history.push({
      stage: 'files-line-replaced', at: nowIso(),
      detail: `Files line replaced by the answer: "${swapped.replaced.old}" -> "${swapped.replaced.new}"`,
    });
  }
  data.history.push({
    stage: 'needs-clarification-resolved', at: nowIso(),
    detail: 'Answered via Chat -- requeued to adhoc/ for a fresh draft pass.',
  });

  const destPath = path.join(pipelineDir, 'queue', 'adhoc', `${taskId}.json`);
  if (fs.existsSync(destPath)) return collisionError(taskId, 'adhoc');
  writeAndUnlink(destPath, data, srcPath);
  await classifyBestEffort(data, { reasonHint: `needs-clarification answered via Chat: ${trimmed.slice(0, 200)}` });
  return { ok: true, id: taskId };
}

// Mirrors api_task_resolve_clarification, task.py:370-403. Deliberately appends NO
// history entry, matching the Python original's own asymmetry with the answer/ route.
async function resolveNeedsClarification(pipelineDir, taskId, paths) {
  if (typeof taskId !== 'string' || !taskId.trim()) {
    return { ok: false, error: 'taskId is required' };
  }
  const found = findAt(pipelineDir, 'needs-clarification', taskId);
  if (!found) return notFoundError(taskId, 'needs-clarification');
  const { path: srcPath, data } = found;

  let prefetchedPaths;
  if (Array.isArray(paths) && paths.length) {
    prefetchedPaths = paths.map(String);
    data.promptContext = data.promptContext || {};
    data.promptContext.prefetchedPaths = prefetchedPaths;
  }
  delete data.needsClarification;

  const destPath = path.join(pipelineDir, 'queue', 'adhoc', `${taskId}.json`);
  if (fs.existsSync(destPath)) return collisionError(taskId, 'adhoc');
  writeAndUnlink(destPath, data, srcPath);
  await classifyBestEffort(data, { reasonHint: 'needs-clarification resolved via Chat file-path picker' });
  return { ok: true, id: taskId, prefetchedPaths };
}

// Mirrors api_task_mark_done_clarification, task.py:457-489. Terminal -- does NOT
// requeue, and (matching the original) never calls classifyRequeue.
async function markNeedsClarificationDone(pipelineDir, taskId) {
  if (typeof taskId !== 'string' || !taskId.trim()) {
    return { ok: false, error: 'taskId is required' };
  }
  const found = findAt(pipelineDir, 'needs-clarification', taskId);
  if (!found) return notFoundError(taskId, 'needs-clarification');
  const { path: srcPath, data } = found;

  data.doneMarker = 'marked done via Chat from Needs Clarification';
  data.history = data.history || [];
  // `status`, not `stage` -- an inconsistency in the original route this ports
  // (task.py:483-485), replicated exactly since some consumer may already key on it.
  data.history.push({ status: 'done', at: nowIso(), note: 'manually marked done from needs-clarification/ (via Chat)' });

  const destPath = path.join(pipelineDir, 'queue', 'done', `${taskId}.json`);
  if (fs.existsSync(destPath)) return collisionError(taskId, 'done');
  writeAndUnlink(destPath, data, srcPath);
  return { ok: true, id: taskId };
}

// Same word/symbol-overlap heuristic as python/dashboard/app.py's
// _repeated_blocker_match + _quoted_symbols/_significant_words/_jaccard
// (app.py:1581-1640) -- best-effort, approximate: a missed match just means no warning,
// a false-positive costs one extra confirm (force:true), never blocks a requeue outright.
const STOPWORDS = new Set([
  'a', 'an', 'the', 'to', 'of', 'for', 'and', 'or', 'in', 'on', 'with', 'is', 'are',
  'this', 'that', 'it', 'be', 'as', 'at', 'by', 'from', 'into', 'not', 'but', 'its',
  'was', 'were', 'has', 'have', 'had', 'do', 'does', 'did',
]);
const QUOTED_SYMBOL_RE = /`([^`]{3,60})`/g;
const REPEATED_BLOCKER_THRESHOLD = 0.3;

function significantWords(text) {
  const out = new Set();
  for (const w of String(text || '').toLowerCase().match(/[a-z0-9_]+/g) || []) {
    if (w.length > 2 && !STOPWORDS.has(w)) out.add(w);
  }
  return out;
}

function quotedSymbols(text) {
  const out = new Set();
  for (const m of String(text || '').matchAll(QUOTED_SYMBOL_RE)) {
    const s = m[1].trim();
    if (s) out.add(s);
  }
  return out;
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let intersection = 0;
  for (const x of a) if (b.has(x)) intersection += 1;
  const union = a.size + b.size - intersection;
  return union ? intersection / union : 0;
}

function repeatedBlockerMatch(task) {
  const currentReason = task.blockedReason || '';
  if (!currentReason) return null;
  const currentSymbols = quotedSymbols(currentReason);
  const currentWords = significantWords(currentReason);
  let best = null;
  for (const prior of task.priorRejectionFeedback || []) {
    const priorText = prior || '';
    const priorSymbols = quotedSymbols(priorText);
    for (const s of currentSymbols) {
      if (priorSymbols.has(s)) return priorText;
    }
    const score = jaccard(currentWords, significantWords(priorText));
    if (score >= REPEATED_BLOCKER_THRESHOLD && (!best || score > best[1])) {
      best = [priorText, score];
    }
  }
  return best ? best[0] : null;
}

// Same cleaning and cap as python/dashboard/routes/task.py _clean_requeue_feedback: strip control characters, trim, cap at 2000 chars. null when nothing is left.
const REQUEUE_FEEDBACK_MAX_CHARS = 2000;
function cleanTypedFeedback(raw) {
  if (typeof raw !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, REQUEUE_FEEDBACK_MAX_CHARS) || null;
}

// True for a decompose record that review rejected and that is still worth splitting again: blocked/ or needs-clarification/, a review rejection, no diff drafted,
// and not a confirmed-atomic leaf or one-file-fix shape.
function isRejectedSplit(data, state) {
  if (state !== 'blocked' && state !== 'needs-clarification') return false;
  if (!data || data.adhocResolution !== 'decompose' || !isReviewRejection(data)) return false;
  if (typeof data.rawDiff === 'string' && data.rawDiff.trim()) return false;
  if (isLeafTask(data)) return false;
  const probe = { ...data };
  stampTaskShape(probe);
  return !shapeBlocksDecompose(probe);
}

// The base the keep-ref capture diffs against: origin/master or origin/main, whichever this repo has
// (the same pair already-exists-check.js looks for). Falls back to origin/master, so a repo with neither fails at capture.
function doneCaptureBase(repoRoot) {
  for (const ref of ['origin/master', 'origin/main']) {
    try {
      execFileSync('git', ['rev-parse', '--verify', '--quiet', `refs/remotes/${ref}`], { cwd: repoRoot, stdio: 'pipe' });
      return ref;
    } catch { /* this repo does not have that base */ }
  }
  return 'origin/master';
}

// Default remote-branch delete, used unless a caller injects deleteRemoteBranch (tests do).
function defaultDeleteRemoteBranch(repoRoot, branch) {
  execFileSync('git', ['push', 'origin', '--delete', branch], { cwd: repoRoot, stdio: 'pipe' });
}

// Runs before the remote delete of a done/ record's branch: captures the head commit and the
// diff against base, pins the head under refs/keep/<taskId>, and writes both onto the record in
// done/ with a requeue reason. Any failure returns { ok: false, error } naming the failed step;
// nothing is deleted and the record stays in done/.
function pinDoneBranchBeforeDelete(srcPath, data, taskId, repoRoot, branch) {
  let captured;
  try {
    captured = captureBranchState(repoRoot, branch, doneCaptureBase(repoRoot));
  } catch (err) {
    return { ok: false, error: `capture failed for ${branch}: ${err.message}; nothing was deleted and the record stays in done/` };
  }
  let keepRef;
  try {
    keepRef = writeKeepRef(repoRoot, taskId, captured.headCommit);
  } catch (err) {
    return { ok: false, error: `keep ref ${err.step || 'write'} failed for ${branch}: ${err.message}; nothing was deleted and the record stays in done/` };
  }
  data.priorPartialDiff = captured.diff;
  data.headCommit = captured.headCommit;
  data.keepRef = keepRef;
  data.requeueReason = 'manual requeue from done/ (via Chat)';
  data.terminalDisposition = 'abandoned';
  data.history = data.history || [];
  data.history.push({
    stage: 'abandoned', at: nowIso(),
    detail: `superseded by a manual requeue from done/ (via Chat); prior branch ${branch} removal requested; head ${captured.headCommit.slice(0, 12)} kept at ${keepRef}`,
  });
  try {
    fs.writeFileSync(srcPath, JSON.stringify(data, null, 2), 'utf8');
  } catch (err) {
    return { ok: false, error: `record write failed for ${taskId}: ${err.message}; nothing was deleted and the record stays in done/` };
  }
  return { ok: true };
}

// Mirrors api_task_requeue, task.py:188-367 (state ∈ blocked/done/archived -> pending),
// the most complex of the four -- repeated-blocker guard, superseded-branch abandonment,
// and the exact fresh-record field allowlist, all ported.
async function requeueBlockedTask(pipelineDir, repoRoot, taskId, { state, force = false, feedback, keepPriority = false, deleteRemoteBranch = defaultDeleteRemoteBranch } = {}) {
  if (typeof taskId !== 'string' || !taskId.trim()) {
    return { ok: false, error: 'taskId is required' };
  }
  if (!['blocked', 'done', 'archived'].includes(state)) {
    return { ok: false, error: 'state must be one of "blocked", "done", or "archived"' };
  }
  const found = state === 'archived' ? findArchived(pipelineDir, taskId) : findAt(pipelineDir, state, taskId);
  if (!found) return notFoundError(taskId, state === 'archived' ? 'done/_archived*' : state);
  const { path: srcPath, data } = found;

  // 2026-12-03 (HUB1166-01 burned 5 retries on a stale `Files:` line): a human-supplied
  // requeue feedback containing a `Files:` or `CORRECTED Files:` line REPLACES the task's
  // earlier one so the plan gate reads the corrected path on the next attempt. The original
  // stays in history; only the planning view is corrected.
  if (feedback) {
    const swapped = replaceFilesLine(data.promptContext.rawText || '', feedback);
    if (swapped.replaced) {
      data.promptContext.rawText = swapped.rawText;
      data.history = data.history || [];
      data.history.push({
        stage: 'files-line-replaced', at: nowIso(),
        detail: `Files line replaced by requeue feedback: "${swapped.replaced.old}" -> "${swapped.replaced.new}"`,
      });
    }
  }

  if (state === 'blocked' && !force) {
    const repeat = repeatedBlockerMatch(data);
    if (repeat) {
      return {
        ok: false,
        error: "This task's rejection looks like the same underlying problem as an earlier "
          + `attempt: "${repeat.slice(0, 220)}" -- redrafting alone hasn't fixed this before `
          + 'and likely will not now without a real change. Tell the human this before '
          + 'retrying with force:true -- do not silently force it yourself.',
        repeatedBlocker: repeat,
      };
    }
  }

  // Superseded-branch abandonment (task.py:269-313, a real 2026-09-13 incident: a
  // requeue silently orphaned the prior unmerged branch, left pushed to GitHub forever
  // with no record anywhere that a later attempt superseded it).
  if (data.terminalDisposition !== 'merged') {
    let appliedBranch = null;
    for (const ev of [...(data.history || [])].reverse()) {
      if (ev && ev.stage === 'applied' && ev.detail) { appliedBranch = ev.detail; break; }
    }
    // A branch other live work sits on (a hub's shared branch) is KEPT: deleting it destroyed the siblings' approved, unmerged commits (HUB0018-01,
    // 2026-10-07; see lib/shared-branch.js). A failing sibling check also keeps it -- a stale pushed branch is the cheap mistake. The redraft stacks on top.
    let shared = { siblings: [] };
    if (appliedBranch) {
      shared = liveSiblingsOnBranch({ pipelineDir, branch: appliedBranch, selfId: data.id });
      if (shared.error) {
        // One retry: a single failed check must not decide the requeue on its own.
        shared = liveSiblingsOnBranch({ pipelineDir, branch: appliedBranch, selfId: data.id });
      }
      if (shared.error) {
        // Refused before any write or branch removal: the record stays where it is and the caller can send the task back again.
        return { ok: false, error: `sibling check failed twice for ${appliedBranch}: ${shared.error}; nothing was changed, try again` };
      }
    }
    if (appliedBranch && shared.siblings.length) {
      data.history = data.history || [];
      data.history.push({
        stage: 'branch-kept', at: nowIso(),
        detail: `requeue (via Chat) kept ${appliedBranch}: shared with ${shared.siblings.map((x) => x.id).join(', ')}; the redraft stacks on it`,
      });
    } else if (appliedBranch && repoRoot) {
      // done/ records pin the branch head and diff (refs/keep/<taskId>) BEFORE the delete; a failed pin keeps the branch and the record.
      const pinned = state === 'done' ? pinDoneBranchBeforeDelete(srcPath, data, taskId, repoRoot, appliedBranch) : null;
      if (pinned && !pinned.ok) return pinned;
      try {
        deleteRemoteBranch(repoRoot, appliedBranch);
        recordBranchRemoval(pipelineDir, { branch: appliedBranch, taskId: data.id, cause: 'superseded-by-requeue', detail: `requeued from ${state}/`, actor: 'chat-requeue' });
      } catch {
        // Non-fatal, same reasoning as the Python route's own try/except: already gone,
        // never actually pushed, or a transient network error are all fine -- the
        // requeue itself must not fail here. (No cross-process branch-cache to
        // invalidate from this Node subprocess -- the dashboard's own cache has a TTL
        // and will pick up the deletion on its next natural refresh.)
      }
      if (!pinned) {
        data.history = data.history || [];
        data.history.push({
          stage: 'abandoned', at: nowIso(),
          detail: `superseded by a manual requeue from ${state}/ (via Chat); prior branch ${appliedBranch} deleted`,
        });
        data.terminalDisposition = 'abandoned';
      }
    }
  }

  const destPath = path.join(pipelineDir, 'queue', 'pending', `${taskId}.json`);
  if (fs.existsSync(destPath)) return collisionError(taskId, 'pending');

  const typedFeedback = cleanTypedFeedback(feedback);
  const history = Array.isArray(data.history) ? [...data.history] : [];
  history.push({
    stage: 'requeued', at: nowIso(), note: `manually requeued from ${state}/ (via Chat)`,
    blockedReasonAtRequeue: data.blockedReason,
    priorRejectionFeedbackAtRequeue: data.priorRejectionFeedback,
    ...(typedFeedback ? { requeueFeedback: typedFeedback } : {}),
  });
  const fresh = {
    id: data.id || taskId,
    domain: data.domain,
    source: data.source,
    title: data.title,
    promptContext: data.promptContext,
    status: 'pending',
    createdAt: data.createdAt || nowIso(),
    history,
  };
  // Coordination fields -- never part of the drafting/review/apply history this reset
  // clears, always carried over verbatim when present (see task.py's own docstring on
  // two real incidents this allowlist protects against).
  for (const key of ['stacked', 'dependsOn', 'prerequisiteHubs', 'atomic', 'noDecompose', 'featureSlug', 'kind', 'blocks', 'severity']) {
    if (key in data) fresh[key] = data[key];
  }
  // Branch pin fields (written only for done/ records by pinDoneBranchBeforeDelete); absent on every other record, so they add no keys there.
  for (const key of ['priorPartialDiff', 'headCommit', 'keepRef', 'requeueReason']) {
    if (key in data) fresh[key] = data[key];
  }
  // Priority fields are dropped by default; a caller that means to keep them (the readmit sweep) passes keepPriority: true.
  if (keepPriority) {
    for (const key of ['humanQueued', 'premiumPriority', 'premiumSetBy', 'premiumSetAt']) {
      if (key in data) fresh[key] = data[key];
    }
  }

  // A rejected split (decompose verdict that review refused) is redone with the reviewers' reasons rather than built whole (lib/draft-context.js reads redoSplit).
  // Only that shape gets the two fields; every other record keeps today's shape.
  if (isRejectedSplit(data, state)) {
    const reasons = [];
    for (const r of [data.blockedReason, ...(Array.isArray(data.priorRejectionFeedback) ? data.priorRejectionFeedback : [])]) {
      if (typeof r === 'string' && r && !reasons.includes(r)) reasons.push(r);
    }
    const typed = cleanTypedFeedback(feedback);
    if (typed) reasons.push(typed);
    if (reasons.length) {
      fresh.redoSplit = true;
      fresh.priorRejectionFeedback = reasons;
    }
  }

  // An ordinary blocked task keeps typed feedback in priorRejectionFeedback (the earlier list plus the text), as the dashboard route does.
  // A redoSplit record already holds the text once, from the reasons above.
  if (typedFeedback && !fresh.redoSplit) {
    const earlier = Array.isArray(data.priorRejectionFeedback) ? data.priorRejectionFeedback : [];
    fresh.priorRejectionFeedback = [...earlier, typedFeedback];
  }
  writeAndUnlink(destPath, fresh, srcPath);
  await classifyBestEffort(data, { reasonHint: `manually requeued from ${state}/ via Chat` });
  return { ok: true, id: taskId };
}

// Retires a task that is waiting in adhoc/ or pending/ and is not being worked on (2026-10-25: Chat filed two tasks into the wrong queue and could not retire
// them -- its four tools only act on stuck tasks, and the dashboard's archive route refuses pending ones too). The record is stamped exactly as the dashboard's
// manual archive stamps a give-up (python/dashboard/app.py _stamp_manual_archive: terminalDisposition 'abandoned', manualArchive {at, from, reason}) with a
// 'withdrawn' history entry, then moved to done/_archived_no_action/, never deleted: requeueBlockedTask(state: 'archived') brings it back. Every other location
// is refused with its name and the file is left untouched (pulling a record out from under a worker or reviewer corrupts it). No classifyRequeue: this is a
// give-up, not a requeue.
function withdrawTask(pipelineDir, taskId, reason) {
  if (typeof taskId !== 'string' || !taskId.trim()) return { ok: false, error: 'taskId is required' };
  const why = typeof reason === 'string' ? reason.trim() : '';
  if (!why) return { ok: false, error: 'reason is required and must be non-empty' };
  let from = 'adhoc';
  let found = findAt(pipelineDir, 'adhoc', taskId);
  if (!found) { from = 'pending'; found = findAt(pipelineDir, 'pending', taskId); }
  if (!found) {
    const where = findTaskAnywhere(pipelineDir, taskId);
    if (!where) return notFoundError(taskId, 'adhoc or pending');
    const place = where.foundState === 'archived' ? 'the archive' : `${where.foundState}/`;
    return {
      ok: false,
      error: `Task '${taskId}' is in ${place}, not in adhoc/ or pending/ -- withdraw_task only retires tasks that are waiting and not being worked on. `
        + 'Use requeue_blocked_task or the other task tools for stuck tasks; in-flight work cannot be withdrawn.',
    };
  }
  const { path: srcPath, data } = found;
  const destPath = path.join(pipelineDir, 'queue', 'done', '_archived_no_action', `${taskId}.json`);
  if (fs.existsSync(destPath)) return collisionError(taskId, 'done/_archived_no_action');

  const at = nowIso();
  data.history = Array.isArray(data.history) ? data.history : [];
  data.history.push({ stage: 'withdrawn', at, detail: why });
  if (!data.terminalDisposition) data.terminalDisposition = 'abandoned';
  data.manualArchive = { at, from, reason: why };
  writeAndUnlink(destPath, data, srcPath);
  return { ok: true, id: taskId, from };
}

// Records a missing-data-source stop on the in-memory task as ONE open clarification request. It moves and writes no file: the draft
// ends with needsClarification so the usual move to needs-clarification/ happens. A second stop with the same fingerprint while a request
// is open is refused and logged. Any other category changes nothing.
function recordMissingDataBlocker(task, stop = {}, { pipelineDir = process.env.AGENT_MANAGER_PIPELINE_DIR } = {}) {
  if (!task || typeof task !== 'object') return { ok: false, error: 'task is required' };
  const { category, conflictingCriterion = null, specText, repoHead = null } = stop || {};
  if (category !== 'missing-data-source') return { ok: false, recorded: false, reason: 'not-missing-data-source' };
  if (typeof specText !== 'string') return { ok: false, error: 'specText is required' };
  const fingerprint = attemptFingerprint(specText, repoHead);
  if (task.needsClarification && task.fingerprint === fingerprint) {
    logPipelineEvent(pipelineDir, 'needs-clarification-refused', { taskId: task.id, fingerprint, category });
    return { ok: false, recorded: false, refused: true, fingerprint };
  }
  task.blockerCategory = category;
  task.conflictingCriterion = conflictingCriterion;
  task.fingerprint = fingerprint;
  task.requestedAt = nowIso();
  task.needsClarification = { reason: 'design-decision', openQuestions: blockerMessage(category, conflictingCriterion) };
  return { ok: true, recorded: true, fingerprint };
}

module.exports = {
  answerReachLine,
  answerNeedsClarification, resolveNeedsClarification, markNeedsClarificationDone, requeueBlockedTask, withdrawTask, replaceFilesLine,
  repeatedBlockerMatch, // exported for direct unit testing
  recordMissingDataBlocker,
};
