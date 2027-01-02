'use strict';

// fabricated-path-retry.js
//
// Recovery steps for an implement draft that cites file paths the repo does not contain:
// one grounded redraft, one degenerate-revision retry, and a block with a recorded reason.
//
// NAME COLLISION: isDegenerateRevision here takes (revised, original) strings. The same name in
// ./path-validator.js takes { text, original }. This module delegates the blank and identity
// checks to that version and adds a prose-only check on top.
//
// All model calls go through the injected localCall. This module does not load the local model client directly.
// attempts is a caller-owned array; every redraft or retry pushes one record onto it.
// localCall may return a string or a promise of one.

const fs = require('fs');
const path = require('path');
const { checkDraftGrounding } = require('../file-path-grounding.js');
const { findNearMatches } = require('./near-match.js');
const pathValidator = require('./path-validator.js');

const SKIP_DIRS = new Set(['node_modules', '.git']);
const CODE_FENCE_RE = /```/;
const JSON_OBJECT_RE = /\{\s*"[^"\n]+"\s*:/;

// Repo-relative paths (forward slashes, sorted) of every regular file under repoRoot.
// Skips node_modules and .git, does not follow symlinks.
function listRealPaths(repoRoot) {
  const out = [];
  walkFiles(repoRoot, repoRoot, out);
  return out.sort();
}

function walkFiles(root, dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (dir === root) throw err;
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walkFiles(root, full, out);
    } else if (entry.isFile()) {
      out.push(path.relative(root, full).split(path.sep).join('/'));
    }
  }
}

// Returns the one real path sharing the fabricated path's basename, or null when there are
// zero or several candidates.
function findCorrectionCandidate(fabricatedPath, repoRoot) {
  const matches = findNearMatches(fabricatedPath, repoRoot);
  return matches.length === 1 ? matches[0] : null;
}

function recordHistory(task, entry) {
  if (!Array.isArray(task.history)) task.history = [];
  task.history.push({ at: new Date().toISOString(), ...entry });
}

// One grounded redraft. Resolves false when no redraft was needed or the redraft is clean
// (the clean draft replaces task.implementResponse). Resolves true when the draft is still
// fabricated after the redraft, or when localCall fails.
// Every call appends exactly one entry to task.history.
async function runGroundedRedraft(task, { localCall, repoRoot, attempts }) {
  const original = task.implementResponse || '';
  const realPaths = listRealPaths(repoRoot);
  const fabricated = checkDraftGrounding(original, realPaths);
  if (fabricated.length === 0) {
    recordHistory(task, { stage: 'grounded-redraft', outcome: 'not-needed' });
    return false;
  }

  const hints = fabricated.map((p) => {
    const candidate = findCorrectionCandidate(p, repoRoot);
    return candidate ? `- ${p} (likely intended: ${candidate})` : `- ${p}`;
  });
  const prompt = [
    'Your previous draft cited file paths that do not exist in this repository:',
    ...hints,
    '',
    'Regenerate the draft. Reference ONLY paths from this list of real repository files:',
    ...realPaths,
    '',
    'Original draft:',
    original,
  ].join('\n');

  let revised;
  try {
    revised = await localCall(prompt);
  } catch (err) {
    const record = { stage: 'grounded-redraft', outcome: 'call-failed', error: String(err && err.message || err) };
    attempts.push(record);
    recordHistory(task, record);
    return true;
  }

  const stillFabricated = typeof revised === 'string' ? checkDraftGrounding(revised, realPaths) : fabricated;
  if (stillFabricated.length > 0) {
    const record = { stage: 'grounded-redraft', outcome: 'still-fabricated', fabricated: stillFabricated };
    attempts.push(record);
    recordHistory(task, record);
    return true;
  }

  task.implementResponse = revised;
  const record = { stage: 'grounded-redraft', outcome: 'clean' };
  attempts.push(record);
  recordHistory(task, record);
  return false;
}

// True when a revision is unusable: not a non-blank string, identical to the original,
// or prose-only (no fenced code block and no JSON object, so no concrete edit).
// Blank and identity checks are delegated to path-validator.js's isDegenerateRevision.
function isDegenerateRevision(revised, original) {
  if (typeof revised !== 'string' || revised.trim() === '') return true;
  if (pathValidator.isDegenerateRevision({ text: revised, original })) return true;
  return !(CODE_FENCE_RE.test(revised) || JSON_OBJECT_RE.test(revised));
}

// One retry of a degenerate revision, using the critique feedback. Resolves true when the
// retry is still degenerate or localCall fails. A clean retry is stored on the history entry
// as `revision`; the caller decides whether to apply it.
// localCall is called at most once.
async function runDegenerateRetry(task, { localCall, attempts }) {
  const original = task.implementResponse || '';
  const feedback = Array.isArray(task.critiqueFeedback)
    ? task.critiqueFeedback.join('\n')
    : String(task.critiqueFeedback || '');
  const prompt = [
    'Your previous revision was rejected as degenerate (empty, unchanged, or prose-only).',
    'Produce the revision as concrete edits (fenced code or JSON), not prose.',
    '',
    'Critique feedback:',
    feedback,
    '',
    'Original:',
    original,
  ].join('\n');

  let revised;
  try {
    revised = await localCall(prompt);
  } catch (err) {
    const record = { stage: 'degenerate-retry', outcome: 'call-failed', error: String(err && err.message || err) };
    attempts.push(record);
    recordHistory(task, record);
    return true;
  }

  const degenerate = isDegenerateRevision(revised, original);
  const record = degenerate
    ? { stage: 'degenerate-retry', outcome: 'degenerate' }
    : { stage: 'degenerate-retry', outcome: 'clean', revision: revised };
  attempts.push(record);
  recordHistory(task, record);
  return degenerate;
}

// One revision of a draft that cites paths the verifier could not confirm. The prompt names each
// unverified path and asks for it to be removed or labelled as a file to be created. The revision is
// stored on the attempt record for the caller to apply; nothing is replaced here.
// localCall is called at most once. Resolves { failed, revision }: failed is true when localCall throws.
async function runUnverifiedPathRevision(task, draft, unverifiedPaths, { localCall, attempts }) {
  if (!Array.isArray(unverifiedPaths) || unverifiedPaths.length === 0) return { failed: false, revision: null };
  const prompt = [
    'Your previous draft cites file paths that could not be verified against the repository or the search results:',
    ...unverifiedPaths.map((p) => `- ${p}`),
    '',
    'Regenerate the draft. For each path above, either remove it or label it explicitly as a file to be created.',
    '',
    'Draft:',
    String(draft || ''),
  ].join('\n');

  let revised;
  try {
    revised = await localCall(prompt);
  } catch (err) {
    const record = { stage: 'unverified-path-revision', outcome: 'call-failed', error: String(err && err.message || err) };
    attempts.push(record);
    recordHistory(task, record);
    return { failed: true, revision: null };
  }

  const record = { stage: 'unverified-path-revision', outcome: 'revised', revision: revised };
  attempts.push(record);
  recordHistory(task, record);
  return { failed: false, revision: revised };
}

// Bounded recovery for a draft that cites paths absent from the repository. runGroundedRedraft is
// called exactly once (no loop). Resolves { fabricated: [] } when the draft is clean afterwards, or
// { fabricated, attempts } naming the paths the draft still cites. This helper never blocks the task;
// the caller decides what to do with the returned paths.
async function recoverFabricatedPaths(task, { localCall, repoRoot, attempts }) {
  const stillFabricated = await runGroundedRedraft(task, { localCall, repoRoot, attempts });
  if (!stillFabricated) return { fabricated: [] };
  const fabricated = checkDraftGrounding(task.implementResponse || '', listRealPaths(repoRoot));
  return { fabricated, attempts };
}

// Blocks the task for human review with the fabricated path and the attempts made.
function blockWithFabricatedPath(task, fabricatedPath, attempts = []) {
  const summary = attempts.length
    ? attempts.map((a, i) => `${i + 1}:${a.stage}=${a.outcome}`).join('; ')
    : 'none';
  task.critiqueOutcome = 'fabricated-path';
  task.blockedStage = 'review';
  task.blockedReason = `Fabricated file path "${fabricatedPath}" is not in the repository. Attempts: ${summary}.`;
  const line = `Fabricated file path ${fabricatedPath}: attempts ${summary}`;
  if (Array.isArray(task.priorRejectionFeedback)) {
    task.priorRejectionFeedback.push(line);
  } else if (typeof task.priorRejectionFeedback === 'string' && task.priorRejectionFeedback) {
    task.priorRejectionFeedback += '\n' + line;
  } else {
    task.priorRejectionFeedback = [line];
  }
  recordHistory(task, { stage: 'block', outcome: 'fabricated-path', fabricatedPath, attempts: attempts.length });
}

module.exports = {
  listRealPaths,
  findCorrectionCandidate,
  runGroundedRedraft,
  isDegenerateRevision,
  runDegenerateRetry,
  blockWithFabricatedPath,
  runUnverifiedPathRevision,
  recoverFabricatedPaths,
};
