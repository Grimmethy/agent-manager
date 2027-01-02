// A request that carries a complete diff which applies to the main branch is built by applying it: it is never planned, never cut,
// and gets no acceptance line from a model. Why: 2026-12-30, finished patches were cut in two (the halves lost the patch and its
// tests) and refused on lines the planner had made up. A diff that no longer applies is an ordinary request again.
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { detectNoSplitDirective } = require('./no-split-directive.js');

const BASE_REFS = ['origin/HEAD', 'origin/main', 'origin/master', 'HEAD'];

// -> { line, files, patch } from every ```diff fence that holds a `diff --git` header, else null.
function findDiffs(text) {
  if (typeof text !== 'string') return null;
  const files = [];
  const blocks = [];
  let line = null;
  let block = null;
  text.split('\n').forEach((l, i) => {
    if (!block) { if (/^```diff\s*$/.test(l)) block = []; return; }
    if (/^```\s*$/.test(l)) {
      if (block.some((b) => b.startsWith('diff --git '))) blocks.push(block.join('\n') + '\n');
      block = null;
      return;
    }
    block.push(l);
    const header = /^diff --git a\/\S+ b\/(\S+)/.exec(l);
    if (!header) return;
    if (line === null) line = i + 1;
    if (!files.includes(header[1])) files.push(header[1]);
  });
  return blocks.length ? { line, files, patch: blocks.join('') } : null;
}

// True when the patch applies, unchanged, to the repo's main branch. It is tried on a throwaway index, so neither the checkout
// nor its index is touched. A repo that cannot be read answers false.
function appliesToMain(repoRoot, patch) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exact-patch-'));
  const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, 'index') };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  const git = (args, input) => execFileSync('git', ['-C', repoRoot, ...args], { env, input, stdio: ['pipe', 'ignore', 'ignore'], timeout: 60000 });
  try {
    const ref = BASE_REFS.find((r) => { try { git(['rev-parse', '--verify', '--quiet', r + '^{commit}']); return true; } catch { return false; } });
    if (!ref) return false;
    git(['read-tree', ref]);
    git(['apply', '--cached', '--check', '-'], patch);
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The repo of this task on this machine: the first of these that is a git folder. A node has its own checkout (nodeRepoPath);
// generatedForRepoRoot is the primary's path and need not exist here.
function repoOfTask(task, repoRoot) {
  const configured = () => { try { return require('../config.js').getConfig().repoRoot; } catch { return null; } };
  const isRepo = (dir) => typeof dir === 'string' && dir !== '' && fs.existsSync(path.join(dir, '.git'));
  return [repoRoot, task.nodeRepoPath, task.generatedForRepoRoot].find(isRepo) || [configured()].find(isRepo) || null;
}

// -> { line, files, patch } when the task's text carries such a patch, else null.
function exactPatchOf(task, repoRoot) {
  const found = findDiffs(task && task.promptContext && task.promptContext.rawText);
  if (!found) return null;
  const root = repoOfTask(task, repoRoot);
  return root && appliesToMain(root, found.patch) ? found : null;
}

const shortHash = (text) => require('crypto').createHash('sha1').update(text).digest('hex').slice(0, 12);
const patchSha = shortHash;

// A finished patch whose own tests fail goes back to whoever wrote it: no model retypes it. Why: 2027-01-01, task 1798817518462 was
// applied, failed its tests in review, and then took five model tries and two hours, with nothing said to the chat that wrote it.
// The review records the failure, the requeue sweep parks the record, and the draft refuses a model while the patch text is the same.

// The patch of the draft under review, when that draft was made by applying it: the last build on the record says so.
function exactBuildSha(task) {
  const built = (task.history || []).filter((e) => e && e.stage === 'implement-started').pop();
  const said = built && /^applied the exact patch ([0-9a-f]{12})\b/.exec(String(built.detail || ''));
  return said ? said[1] : null;
}

function firstError(verdict) {
  const raw = String((verdict.tests && verdict.tests.raw) || '');
  const at = raw.search(/^(?:not ok|FAIL:|ERROR:)/m);
  const tail = at < 0 ? raw : raw.slice(at);
  const node = /^\s*error:[ \t]*(?:\|-?\s*\n\s*)?(.+)$/m.exec(tail);
  const python = /^\w*(?:Error|Exception)\b.*$/m.exec(tail);
  const text = (node && node[1]) || (python && python[0]) || (verdict.reasons || [])[0] || '';
  return String(text).trim().slice(0, 400) || 'no error text';
}

// Called by review with its own test run. A passing run forgets an earlier failure.
function recordExactPatchFailure(task, verdict) {
  if (verdict.status === 'passed') delete task.exactPatchFailed;
  const sha = verdict.status === 'failed' ? exactBuildSha(task) : null;
  if (!sha) return;
  const { renderFailureText } = require('./verification-failure-text.js');
  const names = ((verdict.tests && verdict.tests.failures) || []).map((f) => renderFailureText(f).slice(0, 200)).filter(Boolean);
  task.exactPatchFailed = { ...task.exactPatchFailed, sha, tests: [...new Set(names)].slice(0, 10), error: firstError(verdict) };
}

// True while the request still carries the patch that failed. The text alone is compared: a patch that main has since outgrown is
// still the same patch, and still not one for a model.
function heldExactPatch(task) {
  const failed = task && task.exactPatchFailed;
  if (!failed) return false;
  const found = findDiffs(task.promptContext && task.promptContext.rawText);
  return Boolean(found) && patchSha(found.patch) === failed.sha;
}

// One note in the chat hand-over news folder per patch and failure, so the rounds hand the task to a chat. -> null, else why not.
function writeFailureNote(task, reason) {
  const failed = task.exactPatchFailed;
  const key = failed.sha + '-' + shortHash(JSON.stringify([...failed.tests].sort())).slice(0, 6);
  if (failed.noted === key) return null;
  const handoff = path.join(os.homedir(), '.local/state/agent-manager/chat-handoff');
  try {
    if (!fs.statSync(handoff).isDirectory()) throw new Error(handoff + ' is not a folder');
    const news = path.join(handoff, 'news');
    fs.mkdirSync(news, { recursive: true });
    const number = (/\d{13}(?:-\d+)?$/.exec(task.id) || [task.id.replace(/[^A-Za-z0-9._-]+/g, '-').slice(-80)])[0];
    const name = `exact-patch-failed-${number}-${key}.md`;
    const hidden = path.join(news, `.${name}.${process.pid}`);
    fs.writeFileSync(hidden, `an exact patch failed its tests and goes back to its writer: ${number}\ntask: ${task.id}\n${reason}\n`);
    fs.renameSync(hidden, path.join(news, name));
  } catch (e) {
    return e.message;
  }
  failed.noted = key;
  return null;
}

// Fills needsClarification with what failed and writes the note. The caller moves the record.
function parkExactPatchFailed(task) {
  const { sha, tests, error } = task.exactPatchFailed;
  let reason = `The exact patch ${sha} in the request was applied and failed its tests; no model is asked to retype it. `
    + `Failing tests: ${tests.length ? tests.join('; ') : 'the review named no test'}. First error: ${error}. `
    + 'Replace the diff in the request with a corrected one (do not add a second diff), and it is applied again.';
  const unwritten = writeFailureNote(task, reason);
  if (unwritten) reason += ` The news note could not be written: ${unwritten}`;
  delete task.blockedStage;
  task.blockedReason = reason;
  task.needsClarification = { reason: 'exact-patch-failed', openQuestions: reason };
  require('../task-history.js').appendHistoryEvent(task, 'needs-clarification', `exact-patch-failed: ${sha}, ${tests.length} test(s) named, parked with no model call`);
}

// A finished patch is applied, never retyped by a model. -> { sha } when `git apply` put it in worktreeDir, else null (a model builds).
// The text is untrusted: git apply itself refuses a path outside the tree, under .git, or through a link; a patch that makes or
// changes a link or a submodule is refused here. One that was refused after it was applied is not applied again.
function applyExactPatch(task, worktreeDir) {
  const found = exactPatchOf(task, worktreeDir);
  if (!found || /^(?:new file mode|new mode|index \S+) (?:120000|160000)$/m.test(found.patch)) return null;
  const sha = patchSha(found.patch);
  const history = task.history || [];
  const last = history.map((e) => String(e.detail || '').includes('exact patch ' + sha)).lastIndexOf(true);
  if (last >= 0 && history.slice(last).some((e) => e.stage === 'blocked')) return null;
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  try {
    execFileSync('git', ['-C', worktreeDir, 'apply', '--whitespace=nowarn', '-'], { env, input: found.patch, stdio: ['pipe', 'ignore', 'ignore'], timeout: 60000 });
  } catch {
    return null;
  }
  return { sha };
}

// -> { forbidden, line }: the task may not be split, by its own words or because it carries an exact patch.
function splitForbidden(task) {
  const said = detectNoSplitDirective(task && task.promptContext && task.promptContext.rawText);
  if (said.forbidden) return said;
  const patch = exactPatchOf(task);
  return patch ? { forbidden: true, line: patch.line } : said;
}

// The acceptance lines of an exact-patch task that names none of its own: the patch and the tests it touches, nothing else.
function exactPatchCriteria(patch) {
  const lines = ['The change matches the exact patch in the request, plus only what the request itself asks for beyond the patch.'];
  const js = patch.files.filter((f) => /\.test\.[cm]?js$/.test(f));
  const py = patch.files.filter((f) => /(^|\/)test_[^/]*\.py$/.test(f));
  if (js.length) lines.push('`node --test ' + js.join(' ') + '` passes.');
  if (py.length) lines.push('The tests in ' + py.map((f) => '`' + f + '`').join(', ') + ' pass.');
  return lines;
}

// The start of a draft: however the record came back (answer, requeue, sweep), a held patch is parked and gets no model.
// -> the draft's result, or null to draft as usual.
function parkIfHeldExactPatch(task) {
  if (!heldExactPatch(task)) return null;
  parkExactPatchFailed(task);
  return { succeeded: true, blocked: false, needsClarification: true };
}

module.exports = { findDiffs, appliesToMain, exactPatchOf, applyExactPatch, splitForbidden, exactPatchCriteria,
  recordExactPatchFailure, heldExactPatch, parkExactPatchFailed,
  parkIfHeldExactPatch };
