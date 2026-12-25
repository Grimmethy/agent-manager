'use strict';

// Resolves the files a deep-dive draft cites that were never fetched into its prompt context.
// Reads go only through the injected readFile. No directory scans, no timers, no model calls.
// A cited path is contained lexically under repoRoot: an absolute path, or any path that
// resolves outside repoRoot, is recorded as missing and never read. This is a lexical check
// only; a symlink inside the repo that points outside it is not caught.

const path = require('node:path');

// Errors meaning "this cited path is not a readable file" (absent, a path through a non-directory,
// or a directory). Any other read error is not ours to swallow and is rethrown.
const NOT_A_FILE_CODES = new Set(['ENOENT', 'ENOTDIR', 'EISDIR']);

function isContained(repoRoot, citedPath) {
  if (typeof citedPath !== 'string' || citedPath === '') return false;
  if (path.isAbsolute(citedPath)) return false;
  const rel = path.relative(repoRoot, path.resolve(repoRoot, citedPath));
  if (rel === '' || path.isAbsolute(rel)) return false;
  // Exact '..' or a '..' directory prefix only: a name such as '..notes.md' is a legal file name.
  if (rel === '..' || rel.startsWith('..' + path.sep)) return false;
  return true;
}

async function resolveCitedPaths({ citedPaths, existingFiles, repoRoot, readFile }) {
  const have = new Set((existingFiles || []).map((f) => f.path));
  const files = [];
  const missing = [];
  for (const citedPath of citedPaths || []) {
    if (have.has(citedPath)) continue;
    if (!isContained(repoRoot, citedPath)) {
      missing.push(citedPath);
      continue;
    }
    let content;
    try {
      content = await readFile(path.resolve(repoRoot, citedPath));
    } catch (err) {
      if (err && NOT_A_FILE_CODES.has(err.code)) {
        missing.push(citedPath);
        continue;
      }
      throw err;
    }
    files.push({ path: citedPath, content });
  }
  return { files, missing };
}

module.exports = { resolveCitedPaths };
