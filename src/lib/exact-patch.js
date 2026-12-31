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

// A finished patch is applied, never retyped by a model. -> { sha } when `git apply` put it in worktreeDir, else null (a model builds).
// The text is untrusted: git apply itself refuses a path outside the tree, under .git, or through a link; a patch that makes or
// changes a link or a submodule is refused here. One that was refused after it was applied is not applied again.
function applyExactPatch(task, worktreeDir) {
  const found = exactPatchOf(task, worktreeDir);
  if (!found || /^(?:new file mode|new mode|index \S+) (?:120000|160000)$/m.test(found.patch)) return null;
  const sha = require('crypto').createHash('sha1').update(found.patch).digest('hex').slice(0, 12);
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

module.exports = { findDiffs, appliesToMain, exactPatchOf, applyExactPatch, splitForbidden, exactPatchCriteria };
