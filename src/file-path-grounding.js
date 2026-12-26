'use strict';

// File-path grounding utility (HUB0957 · 1/2).
//
// Extracts file paths from free-text drafts, checks which of those paths were
// actually surfaced by a harness search, and returns only the unfound ones.
// Used by the blocked-task classification pipeline to detect ungrounded drafts
// that cite files the harness never found.

// Regex extracted from the task contract (HUB0957). Matches common source
// file extensions preceded by an alphanumeric path-like prefix. The negative
// lookaheads exclude line-number citations (e.g. "src/foo.js:42") and
// function-call citations (e.g. "src/foo.js()").
const FILE_PATH_REGEX = /[A-Za-z0-9_.\-\/\\]+\.(?:js|jsx|ts|tsx|py|json|md|csv)\b(?!\s*:\s*\d)(?!\()/g;

/**
 * Extract all file paths from a draft string.
 *
 * @param {string} draft - The draft text to scan.
 * @returns {string[]} Unique file paths found in the draft.
 */
function extractFilePaths(draft) {
  const matches = draft.match(FILE_PATH_REGEX);
  if (!matches) return [];
  return [...new Set(matches)];
}

/**
 * Check whether a specific path appears in the search results.
 *
 * @param {string} path - The file path to check.
 * @param {string[]} searchResults - The list of paths the harness found.
 * @returns {boolean} True if the path is among the search results.
 */
function isPathFound(path, searchResults) {
  return searchResults.some((found) => samePath(path, found));
}

/**
 * Two paths name the same file when they are equal, or when one is a
 * repo-relative path and the other is a trailing segment of it on a `/`
 * boundary (e.g. `foo.js` vs `src/foo.js`). `other/foo.js` does not match
 * `src/bar/foo.js`: the shorter path is not a whole-segment tail of the longer.
 *
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function samePath(a, b) {
  if (a === b) return true;
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  return longer.endsWith('/' + shorter);
}

/**
 * Check draft grounding against harness search results.
 *
 * Returns the unique file paths cited in the draft that were NOT found in
 * the harness search results. This is the set of paths that would need to
 * be flagged as ungrounded.
 *
 * @param {string} draft - The draft text to check.
 * @param {string[]} searchResults - The list of paths the harness found.
 * @returns {string[]} Unique unfound paths from the draft.
 */
function checkDraftGrounding(draft, searchResults) {
  const paths = extractFilePaths(draft);
  const uniquePaths = [...new Set(paths)];
  const unfoundPaths = uniquePaths.filter((path) => !isPathFound(path, searchResults));
  return unfoundPaths;
}

module.exports = {
  checkDraftGrounding,
  extractFilePaths,
  isPathFound,
};
