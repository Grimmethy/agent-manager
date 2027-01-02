'use strict';

// Pre-test patch check for executed verification (HUB1124 2/5). Runs BEFORE the diff is applied to the scratch worktree, so tests are never spent on a
// diff that is empty or cannot apply. A dry run only: `git apply --check` reads the patch and writes nothing to the worktree.
//
// Returns { kind: 'ok' | 'patch-empty' | 'patch-apply-failed' | 'grounding-missing-path', detail, conflictDetail? }.
// 'grounding-missing-path' means the diff's base ref does not contain a file the diff edits (git: "does not exist in index"); it carries the exact path in `path`.

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Run git apply with the given args (stdin via input). Returns { ok, stderr }.
function runGitApply(worktree, diff, args) {
  try {
    execFileSync('git', ['apply', ...args], {
      cwd: worktree,
      input: diff,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 30000,
    });
    return { ok: true, stderr: '' };
  } catch (e) {
    const stderr = e && e.stderr ? String(e.stderr).trim() : '';
    return { ok: false, stderr };
  }
}

// Parse git stderr from a failed apply into structured conflict detail.
// Recognised patterns:
//   error: patch failed: <path>:<line>
//   error: <path>: patch does not apply
//   diff --git a/<path> b/<path>
//   @@ -<start>,<count> +<start>,<count> @@
//   --- a/<path>
//   +++ b/<path>
// Returns an array of { filePath, hunkStartLine, hunkEndLine, context }.
function parseConflictDetail(stderr) {
  if (!stderr) return [];
  const lines = String(stderr).split('\n');
  const entries = [];
  let currentPath = null;
  let currentStart = null;
  let currentEnd = null;
  let currentContext = [];

  function flush() {
    if (currentPath) {
      entries.push({
        filePath: currentPath,
        hunkStartLine: currentStart !== null ? currentStart : null,
        hunkEndLine: currentEnd !== null ? currentEnd : null,
        context: currentContext.slice(),
        groundingMissing: currentContext.some((l) => /does not exist in index$/.test(l)),
      });
    }
    currentPath = null;
    currentStart = null;
    currentEnd = null;
    currentContext = [];
  }

  for (const line of lines) {
    // error: patch failed: <path>:<line>
    const pfMatch = line.match(/^error: patch failed: (.+):(\d+)$/);
    if (pfMatch) {
      flush();
      currentPath = pfMatch[1];
      currentStart = parseInt(pfMatch[2], 10);
      currentEnd = null;
      currentContext.push(line);
      continue;
    }
    // error: <path>: patch does not apply
    const pdMatch = line.match(/^error: (.+): patch does not apply$/);
    if (pdMatch) {
      flush();
      currentPath = pdMatch[1];
      currentStart = null;
      currentEnd = null;
      currentContext.push(line);
      continue;
    }
    // error: <path>: does not exist in index (the base ref lacks a file the diff edits)
    const missingMatch = line.match(/^error: (.+): does not exist in index$/);
    if (missingMatch) {
      flush();
      currentPath = missingMatch[1];
      currentStart = null;
      currentEnd = null;
      currentContext.push(line);
      continue;
    }
    // diff --git a/<path> b/<path>
    const diffMatch = line.match(/^diff --git a\/(\S+) b\/(\S+)/);
    if (diffMatch) {
      flush();
      currentPath = diffMatch[1];
      currentContext.push(line);
      continue;
    }
    // @@ -<start>,<count> +<start>,<count> @@
    const hunkMatch = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (hunkMatch) {
      if (currentStart === null) currentStart = parseInt(hunkMatch[1], 10);
      if (hunkMatch[2]) currentEnd = currentStart + parseInt(hunkMatch[2], 10) - 1;
      currentContext.push(line);
      continue;
    }
    // --- a/<path> / +++ b/<path>
    if (line.startsWith('--- a/') || line.startsWith('+++ b/')) {
      currentContext.push(line);
      continue;
    }
  }
  flush();
  return entries;
}

// True when every file header in the diff is a creation (--- /dev/null): such a diff needs no base blob or index entry.
function isCreationOnly(diff) {
  const headers = String(diff || '').split('\n').filter((l) => l.startsWith('--- '));
  return headers.length > 0 && headers.every((l) => l === '--- /dev/null');
}

function defaultCheck(worktree, diff) {
  try {
    execFileSync('git', ['apply', '--check', '-'], {
      cwd: worktree,
      input: diff,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 30000,
    });
    return { ok: true };
  } catch (e) {
    const stderr = e && e.stderr ? String(e.stderr).trim() : '';
    return { ok: false, reason: stderr || String((e && e.message) || e) };
  }
}

// Checks the diff against a named ref's tree (e.g. origin/<hub branch>) instead of the live worktree. The ref's tree is read into a throwaway index
// (GIT_INDEX_FILE), so the real index and working tree are untouched, and `git apply --cached --check` runs against that index. Writes nothing.
// An unknown ref makes read-tree throw; the caller treats that as no precheck, not as "diff does not apply".
function checkAgainstRef(worktree, diff, baseRef) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'precheck-index-'));
  const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, 'index') };
  try {
    try {
      execFileSync('git', ['read-tree', baseRef], { cwd: worktree, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 });
    } catch (e) {
      // A diff of new files only needs no base: with an unreadable ref it is still checked, against the worktree. Any other diff keeps the old answer (no precheck).
      if (!isCreationOnly(diff)) throw e;
      const created = runGitApply(worktree, diff, ['--check']);
      if (created.ok) return { kind: 'ok', detail: `the new file(s) can be created (${baseRef} is not readable, checked against the worktree)` };
      return { kind: 'patch-apply-failed', detail: `the diff does not apply to the scratch worktree: ${created.stderr || 'unknown'}`, conflictDetail: parseConflictDetail(created.stderr) };
    }
    try {
      execFileSync('git', ['apply', '--cached', '--check', '-'], { cwd: worktree, env, input: diff, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 30000 });
    } catch (e) {
      const stderr = e && e.stderr ? String(e.stderr).trim() : '';
      const conflictDetail = parseConflictDetail(stderr);
      const missing = conflictDetail.find((c) => c.groundingMissing);
      // A missing grounding path is reported as its own result, never as a generic apply failure.
      if (missing) return { kind: 'grounding-missing-path', detail: `grounding path ${missing.filePath} is missing from ${baseRef}`, path: missing.filePath, conflictDetail };
      return { kind: 'patch-apply-failed', detail: `the diff does not apply to the scratch worktree: ${stderr || String((e && e.message) || e)}`, conflictDetail };
    }
    return { kind: 'ok', detail: `the diff applies cleanly to ${baseRef}` };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Retry ladder: --check -> --3way --check -> (diagnostic) -> structured failure.
// Backward-compatible: if deps.check is provided, use it as the sole strategy.
function precheckPatch({ diff, worktree, deps = {}, baseRef = null } = {}) {
  if (!String(diff || '').trim()) return { kind: 'patch-empty', detail: 'the diff is empty' };
  if (!worktree || typeof worktree !== 'string') {
    return { kind: 'patch-apply-failed', detail: 'no scratch worktree to check the patch against' };
  }

  // Backward-compat: if caller supplies their own check, use it directly.
  if (typeof deps.check === 'function') {
    const r = deps.check(worktree, diff);
    if (!r || !r.ok) {
      return { kind: 'patch-apply-failed', detail: `the diff does not apply to the scratch worktree: ${(r && r.reason) || 'unknown'}` };
    }
    return { kind: 'ok', detail: 'the diff applies cleanly' };
  }

  // A named base ref (a stacked piece's hub branch) is checked directly, not the live worktree.
  if (baseRef) return checkAgainstRef(worktree, diff, baseRef);

  // Step 1: primary --check
  let r = runGitApply(worktree, diff, ['--check']);
  if (r.ok) return { kind: 'ok', detail: 'the diff applies cleanly' };

  // Step 2: --3way --check fallback (works when base blob is in object store)
  r = runGitApply(worktree, diff, ['--3way', '--check']);
  if (r.ok) return { kind: 'ok', detail: 'the diff applies cleanly (3-way)' };

  // Step 3: final failure with structured conflict detail
  const conflictDetail = parseConflictDetail(r.stderr);
  const detail = `the diff does not apply to the scratch worktree: ${r.stderr || 'unknown'}`;
  return { kind: 'patch-apply-failed', detail, conflictDetail };
}

module.exports = { precheckPatch, parseConflictDetail, runGitApply };
