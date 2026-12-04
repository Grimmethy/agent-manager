'use strict';

// Pre-test patch check for executed verification (HUB1124 2/5). Runs BEFORE the diff is applied to the scratch worktree, so tests are never spent on a
// diff that is empty or cannot apply. A dry run only: `git apply --check` reads the patch and writes nothing to the worktree.
//
// Returns { kind: 'ok' | 'patch-empty' | 'patch-apply-failed', detail, conflictDetail? }.

const { execFileSync } = require('node:child_process');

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

// Retry ladder: --check -> --3way --check -> (diagnostic) -> structured failure.
// Backward-compatible: if deps.check is provided, use it as the sole strategy.
function precheckPatch({ diff, worktree, deps = {} } = {}) {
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
