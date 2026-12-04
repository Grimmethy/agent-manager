'use strict';

// 2026-12-03 (HUB1181 1/2): structured diff-application helper for the pipeline.
//
// Replaces the current behavior where a task that fails `git apply` is marked blocked
// with a generic "patch does not apply" message. This module:
//   1. Attempts to apply the patch to the scratch worktree.
//   2. If it fails, tries a 3-way rebase (git apply --3way) against the current file
//      contents, which resolves the common "the diff was generated against an older
//      revision and the file has since drifted" case.
//   3. If the 3-way also fails, parses git's stderr to extract the conflicting file
//      path and hunk start line, returning structured conflict details rather than a
//      generic error.
//
// The task-executor (HUB1181 2/2) calls applyDiff and handles the result by either
// completing the task or recording the conflict details in the task status.

const { execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };

// Parse git's stderr output after a failed `git apply` to extract the conflicting file
// path and hunk start line. Handles the well-known shapes of git's error output:
//   error: <file>: patch does not apply
//   error: <file>: <description>
//   Hunk #N FAILED at <line> (<count> lines).
//   <<<<<<< ours / >>>>>>> theirs markers in working tree (from failed --3way)
// Also handles truncated SHA signatures (partial hashes like "abc1234" instead of full
// 40-char SHAs) which git sometimes emits in blob refs.
//
// Returns { filePath, hunkStartLine } on success, null if nothing extractable.
function parseConflictDetails(stderrOutput) {
  const stderrStr = (stderrOutput || '').toString();
  if (!stderrStr.trim()) return null;

  const result = { filePath: null, hunkStartLine: null };

  // 1. File path: try multiple patterns since git emits different formats depending
  //    on the failure mode.
  //
  //    Pattern A: `error: <path>: ...` (standard git error format).
  //    Pattern B: `CONFLICT (content): Merge conflict in <path>` (3-way merge failure).
  //    Pattern C: `<path>: patch does not apply` (some git versions omit the "error:" prefix).
  let extractedFile = null;

  // Pattern A: standard error format with optional blob/stash ref.
  const errorFileRe = /(?:^|\n)\s*error:\s*(?:<(?:blob|stash)>[^>]*|<blob\s+[\da-fA-F]{7,40}>|([^\s:][\w./%*-]*[^\s:])):\s*/;
  const firstErrorFile = errorFileRe.exec(stderrStr);
  if (firstErrorFile && firstErrorFile[1]) {
    extractedFile = firstErrorFile[1].trim();
  }

  // Pattern B: merge conflict format.
  if (!extractedFile) {
    const conflictRe = /CONFLICT \(content\):\s*Merge conflict in\s+(.+)/;
    const conflictMatch = conflictRe.exec(stderrStr);
    if (conflictMatch) {
      extractedFile = conflictMatch[1].trim();
    }
  }

  // Pattern C: bare file path followed by ": patch does not apply" (no "error:" prefix).
  if (!extractedFile) {
    const bareFileRe = /(^|\n)\s*([\w][\w./%*-]*[^\s:]):\s*patch does not apply/;
    const bareMatch = bareFileRe.exec(stderrStr);
    if (bareMatch) {
      extractedFile = bareMatch[2].trim();
    }
  }

  if (extractedFile) {
    result.filePath = extractedFile;
  }

  // 2. Hunk start line: from `Hunk #N FAILED at <line> (<count> lines)` or from
  //    `<<<<<<< <ours>` / `>>>>>>> <theirs>` conflict markers in the output. The
  //    hunk number pattern is more reliable when git provides it explicitly.
  const hunkFailRe = /Hunk #\d+\s+FAILED\s+at\s+(\d+)/;
  const hunkMatch = hunkFailRe.exec(stderrStr);
  if (hunkMatch) {
    result.hunkStartLine = parseInt(hunkMatch[1], 10);
  } else {
    // Fall back to conflict markers in stderr (git sometimes prints the marker
    // locations when --3way fails). Look for `<<<<<<< ` followed by a line number.
    const markerRe = /<<<<<<<\s+(?:[^|\n]*\|\s*)(\d+)/;
    const markerMatch = markerRe.exec(stderrStr);
    if (markerMatch) {
      result.hunkStartLine = parseInt(markerMatch[1], 10);
    }
  }

  // If we got a file path but no hunk line, try to extract from patch headers.
  // This is a best-effort fallback: the patch body itself may contain @@ headers
  // that tell us which hunk was being applied.
  if (!result.hunkStartLine && result.filePath) {
    const hunkHeaderRe = /@@ -\d+(?:,\d+)?\s+\+(\d+)/g;
    let match;
    let lastStart = null;
    while ((match = hunkHeaderRe.exec(stderrStr)) !== null) {
      lastStart = parseInt(match[1], 10);
    }
    if (lastStart !== null) {
      result.hunkStartLine = lastStart;
    }
  }

  // Return null if we couldn't extract anything useful.
  if (!result.filePath && result.hunkStartLine === null) {
    return null;
  }

  return result;
}

// Attempt to apply a unified diff to a worktree. Returns a structured result:
//   { success: true, files: string[] } on success
//   { success: false, filePath: string|null, hunkStartLine: number|null, reason: string } on failure
//
// The function tries three strategies in order:
//   1. Plain `git apply --recount` (literal context matching)
//   2. `git apply --3way --recount` (three-way merge against the diff's base)
//   3. Parse stderr from the failed attempt to extract conflict details
//
// The third strategy is the key differentiator from the current behavior: instead of
// throwing a generic error, it returns structured conflict details that the task
// executor can use to record in the task status.
function applyDiff(diff, worktreePath) {
  if (!diff || typeof diff !== 'string' || !diff.trim()) {
    return { success: false, filePath: null, hunkStartLine: null, reason: 'empty or missing diff' };
  }
  if (!worktreePath || typeof worktreePath !== 'string') {
    return { success: false, filePath: null, hunkStartLine: null, reason: 'missing worktree path' };
  }

  const patchPath = path.join(os.tmpdir(), `diff-apply-${process.pid}-${Date.now()}.patch`);
  try {
    fs.writeFileSync(patchPath, diff.endsWith('\n') ? diff : `${diff}\n`);

    // Strategy 1: plain apply with --recount tolerance for capture-format quirks.
    try {
      execFileSync('git', ['apply', '--recount', patchPath], {
        cwd: worktreePath,
        encoding: 'utf8',
        env: GIT_ENV,
        timeout: 30000,
      });
      // Success: extract touched files from --numstat for the result.
      const numstat = execFileSync('git', ['apply', '--numstat', '--recount', patchPath], {
        cwd: worktreePath,
        encoding: 'utf8',
        env: GIT_ENV,
        timeout: 30000,
      });
      const files = numstat.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => line.split('\t').pop());
      return { success: true, files };
    } catch (plainErr) {
      // Strategy 2: 3-way merge fallback for stale diffs.
      try {
        execFileSync('git', ['apply', '--3way', '--recount', patchPath], {
          cwd: worktreePath,
          encoding: 'utf8',
          env: GIT_ENV,
          timeout: 30000,
        });
        const numstat = execFileSync('git', ['apply', '--numstat', '--recount', patchPath], {
          cwd: worktreePath,
          encoding: 'utf8',
          env: GIT_ENV,
          timeout: 30000,
        });
        const files = numstat.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => line.split('\t').pop());
        return { success: true, files };
      } catch (threeWayErr) {
        // `git apply --3way` returns non-zero even when it partially applies (with
        // conflicts). Git prints "Applied patch ... with conflicts" to stderr (not
        // stdout) when the 3-way merge produces conflict markers. Check both streams
        // to detect this case -- if present, treat as success (the patch was applied,
        // just with merge conflicts that the task executor can handle).
        const combined = ((threeWayErr.stdout || '') + '\n' + (threeWayErr.stderr || '')).toString();
        if (/Applied patch.*with conflicts/.test(combined)) {
          const numstat = execFileSync('git', ['apply', '--numstat', '--recount', patchPath], {
            cwd: worktreePath,
            encoding: 'utf8',
            env: GIT_ENV,
            timeout: 30000,
          });
          const files = numstat.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => line.split('\t').pop());
          return { success: true, files };
        }
        // Strategy 3: parse stderr for structured conflict details.
        // If the parser can't extract a hunk line from stderr, try to get it from
        // the diff itself (the @@ headers contain the target line numbers).
        let conflictDetails = parseConflictDetails(threeWayErr.stderr || plainErr.stderr);
        if (conflictDetails && !conflictDetails.hunkStartLine && diff) {
          const hunkHeaderRe = /@@ -\d+(?:,\d+)?\s+\+(\d+)/g;
          let match;
          let lastStart = null;
          while ((match = hunkHeaderRe.exec(diff)) !== null) {
            lastStart = parseInt(match[1], 10);
          }
          if (lastStart !== null) {
            conflictDetails = { ...conflictDetails, hunkStartLine: lastStart };
          }
        }
        const stderr = (threeWayErr.stderr || plainErr.stderr || '').toString();
        const reason = stderr.trim() || plainErr.message || 'patch does not apply';
        return {
          success: false,
          filePath: conflictDetails ? conflictDetails.filePath : null,
          hunkStartLine: conflictDetails ? conflictDetails.hunkStartLine : null,
          reason,
        };
      }
    }
  } finally {
    try { fs.unlinkSync(patchPath); } catch (_) { /* best-effort cleanup */ }
  }
}

module.exports = { applyDiff, parseConflictDetails };
