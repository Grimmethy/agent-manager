'use strict';

// Repo-wide file listing for grounding (step 1 of 3).
// Lists every file under a repo root as a sorted, repo-relative, forward-slash path.
// Deliberately has NO depth, extension, or ignore filter: .git and node_modules are listed
// if present. Symlinks are skipped (not followed), so a symlinked directory cannot loop.
// Reads file names only, never file contents. No cap, timeout, timer, or poll.

const fs = require('node:fs');
const path = require('node:path');

function walk(dir, root, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) walk(full, root, out);
    else if (e.isFile()) out.push(path.relative(root, full).split(path.sep).join('/'));
  }
  return out;
}

// Returns { files, scope: { root, filters }, count, elapsedMs }.
// filters is always [] here: no filter is applied to the listing.
function listRepoFiles(repoRoot) {
  const started = Date.now();
  const root = path.resolve(repoRoot);
  const files = walk(root, root, []).sort();
  const elapsedMs = Date.now() - started;
  return { files, scope: { root, filters: [] }, count: files.length, elapsedMs };
}

module.exports = { listRepoFiles };
