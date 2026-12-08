'use strict';

// Per-repo runtime data paths: files a pipeline run writes into a repo that are
// expected to be dirty and should not block an apply. Keys are project labels as
// listProjects() (src/chat-projects.js) reports them: the `label` from projects.json,
// or the basename of repoRoot when no label is set. Patterns are repo-relative,
// forward-slash paths where `*` matches within one path segment only.
// Node built-ins only; no glob dependency.

const RUNTIME_DATA_PATHS = {
  storyforge: ['stories/enough.json'],
  books: ['reports/*.json'],
  'feature-forge': ['features/*/checklist.md'],
};

function escapeRegex(s) {
  return s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

function patternToRegExp(pattern) {
  const body = pattern.split('*').map(escapeRegex).join('[^/]*');
  return new RegExp('^' + body + '$');
}

const COMPILED = {};
for (const key of Object.keys(RUNTIME_DATA_PATHS)) {
  COMPILED[key] = RUNTIME_DATA_PATHS[key].map(patternToRegExp);
}

// True when relPath (repo-relative) is a runtime data file for repoKey.
// Returns false for unknown keys, absolute paths, and any `..` segment.
function isRuntimeDataPath(repoKey, relPath) {
  if (typeof relPath !== 'string' || !relPath) return false;
  if (!Object.prototype.hasOwnProperty.call(COMPILED, repoKey)) return false;
  const norm = relPath.split('\\').join('/');
  if (norm.startsWith('/') || /^[A-Za-z]:/.test(norm)) return false;
  if (norm.split('/').includes('..')) return false;
  return COMPILED[repoKey].some((re) => re.test(norm));
}

module.exports = { RUNTIME_DATA_PATHS, isRuntimeDataPath };
