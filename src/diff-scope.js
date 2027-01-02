'use strict';

// diff-scope.js -- is a diff inside the task's declared Files: scope?
//
// Pure: no filesystem, no git, no process calls. Parses only the `diff --git a/... b/...`
// header lines from a unified diff and compares the captured paths against a caller-supplied
// allowlist. The header regex is copied verbatim from src/review-comment-only.js (which
// exports parseDiff but we do not import it here, because parseDiff also looks at hunk
// headers and we only need the file list).
//
// Exported: findOutOfScopePaths(diffText, filesList) => string[]
//   Returns the paths the diff touches that are NOT in filesList. Empty array means in scope.

// Copied from src/review-comment-only.js (parseDiff's own header regex).
const DIFF_HEADER_RE = /^diff --git a\/(.+?) b\/(.+)$/;

function findOutOfScopePaths(diffText, filesList) {
  if (typeof diffText !== 'string' || !diffText) return [];
  if (!Array.isArray(filesList)) return [];
  const allowed = new Set(filesList);
  const out = [];
  const seen = new Set();
  const lines = diffText.replace(/\r\n/g, '\n').split('\n');
  for (const line of lines) {
    const m = DIFF_HEADER_RE.exec(line);
    if (!m) continue;
    const aPath = m[1];
    const bPath = m[2];
    // A rename: both sides are part of the change.
    const paths = [aPath, bPath];
    for (const p of paths) {
      if (!allowed.has(p) && !seen.has(p)) {
        seen.add(p);
        out.push(p);
      }
    }
  }
  return out;
}

module.exports = { findOutOfScopePaths };
