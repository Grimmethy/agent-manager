'use strict';

// task.firstBuild: the facts of the FIRST draft that built something, kept on the record for good. task.rawDiff is overwritten (or deleted) by every redraft and requeue, so a task that
// reached a dead end after several drafts could not say what its first attempt changed or lacked (the dead-end register, agent-manager-pipeline-ops, reads this field).
//
//   { built: false, attemptNo, at }                        nothing was built yet (the first attempt produced no change); a later attempt's build replaces it
//   { built: true, attemptNo, at, from: 'diff' | 'edit-set', baseSha, headSha, sourceSha256, files: [{ path, added, removed }], added, removed }
//
// Once built is true nothing here rewrites it, except headSha, filled once when exactly that build is pushed to a branch. It is in none of the requeue strip lists.
// attemptNo says which attempt built it. A record that already had draft attempts before this field existed is never stamped: its first build may be gone, and a later
// attempt's diff is not it. 'edit-set' is a Group-B draft that has no captured diff at draft time: the files it names, with no line counts (not guessed).

const crypto = require('crypto');

// [{ path, added, removed }] per touched file, parsed from a unified diff. Deterministic, no
// model. Counts content lines only (the +++/--- file headers are not content).
function parseDiffSections(rawDiff) {
  const sections = [];
  let cur = null;
  for (const line of String(rawDiff || '').split('\n')) {
    const header = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (header) { cur = { path: header[2], added: 0, removed: 0, binary: false }; sections.push(cur); continue; }
    if (!cur) continue;
    if (/^Binary files .* differ$/.test(line) || line === 'GIT binary patch' || line.includes('\u0000')) { cur.binary = true; continue; }
    if (cur.binary || line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) cur.added += 1;
    else if (line.startsWith('-')) cur.removed += 1;
  }
  return sections;
}

// Text files only: { path, added, removed }. A binary section has no line counts and is left out here (see binaryDiffPaths).
function summarizeDiffStat(rawDiff) {
  return parseDiffSections(rawDiff).filter((s) => !s.binary).map(({ path, added, removed }) => ({ path, added, removed }));
}

// Paths of the binary sections in a unified diff (no counts). Lets a binary file be shown as such, not dropped silently.
function binaryDiffPaths(rawDiff) {
  return parseDiffSections(rawDiff).filter((s) => s.binary).map((s) => s.path);
}

const digest = (text) => crypto.createHash('sha256').update(String(text)).digest('hex');

// What each running attempt has seen, held outside the attempt record so none of it is written to task.draftAttempts.
const running = new WeakMap();

// At the start of a draft attempt: what the record already held, so a stale diff from an earlier run is not read as this attempt's.
function startAttempt(task, attempt) {
  if (!task || !attempt) return;
  running.set(attempt, { diffBefore: task.rawDiff || '', implementBefore: task.implementResponse || '', builtDiff: '' });
}

// An implement tier's full diff, seen before the attempt record cuts it. The first non-empty one of the attempt is kept (a blocked pass leaves task.rawDiff empty).
function noteAttemptDiff(attempt, diff) {
  const state = attempt && running.get(attempt);
  if (state && !state.builtDiff && typeof diff === 'string' && diff.trim()) state.builtDiff = diff;
}

function editSetPaths(implementResponse) {
  const set = require('./diff-extractor.js').extractEditSet({ implementResponse });
  return set ? [...new Set(set.filter((e) => ['create', 'edit', 'delete'].includes(e.mode)).map((e) => e.file))] : [];
}

// At the end of a draft attempt. Consumes task._draftBaseSha (set by whoever made the draft's worktree).
function stampFirstBuild(task, attempt, { now = () => new Date().toISOString() } = {}) {
  if (!task || !attempt) return;
  const state = running.get(attempt);
  const baseSha = task._draftBaseSha || null;
  delete task._draftBaseSha;
  if (!state) return;
  running.delete(attempt);
  const have = task.firstBuild;
  if (have && have.built) return;
  if (!have && attempt.attemptNo !== 1) return;

  let diff = state.builtDiff;
  if (!diff && typeof task.rawDiff === 'string' && task.rawDiff.trim() && (task.rawDiff !== state.diffBefore || task.preDrafted === true)) diff = task.rawDiff;
  let source = diff;
  let from = 'diff';
  let files = diff ? summarizeDiffStat(diff) : [];
  if (!files.length && typeof task.implementResponse === 'string' && task.implementResponse !== state.implementBefore) {
    files = editSetPaths(task.implementResponse).map((path) => ({ path }));
    source = task.implementResponse;
    from = 'edit-set';
  }
  if (!files.length) {
    if (!have) task.firstBuild = { built: false, attemptNo: attempt.attemptNo, at: now() };
    return;
  }
  const total = (key) => (from === 'diff' ? files.reduce((n, f) => n + f[key], 0) : null);
  task.firstBuild = { built: true, attemptNo: attempt.attemptNo, at: now(), from, baseSha, headSha: null, sourceSha256: digest(source), files, added: total('added'), removed: total('removed') };
}

// Writes the diff a draft captured, with the commit it was made on (task._draftBaseSha, set with the worktree) in task.draftBase = { sha, diffSha256 }.
// The digest ties the two together: a diff written later by anything else no longer matches, so a base is never read for the wrong diff.
function setDraftDiff(task, diff) {
  task.rawDiff = diff;
  if (diff && task._draftBaseSha) task.draftBase = { sha: task._draftBaseSha, diffSha256: digest(diff) };
  else delete task.draftBase;
}

// The commit the record's rawDiff was made on, or null when the record does not prove it. A record drafted before draftBase existed has it in firstBuild when
// that build is still the diff on the record.
function diffBaseOf(task) {
  if (!task || typeof task.rawDiff !== 'string' || !task.rawDiff) return null;
  const sha256 = digest(task.rawDiff);
  const { draftBase, firstBuild } = task;
  const sha = draftBase && draftBase.diffSha256 === sha256 ? draftBase.sha : firstBuild && firstBuild.sourceSha256 === sha256 ? firstBuild.baseSha : null;
  return /^[0-9a-f]{40,64}$/.test(String(sha)) ? sha : null;
}

// The branch head, once, when the diff (or edit set) on the record being pushed is exactly the first build's.
function recordFirstBuildHead(task, headSha) {
  const fb = task && task.firstBuild;
  if (!fb || !fb.built || fb.headSha || !headSha) return;
  const source = fb.from === 'diff' ? task.rawDiff : task.implementResponse;
  if (typeof source === 'string' && source && digest(source) === fb.sourceSha256) fb.headSha = headSha;
}

module.exports = { summarizeDiffStat, binaryDiffPaths, startAttempt, noteAttemptDiff, stampFirstBuild, recordFirstBuildHead, setDraftDiff, diffBaseOf };
