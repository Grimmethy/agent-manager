'use strict';
// resolveMissingPremise(task, repoRoot): resolves a missing file path named by a task
// against one bounded walk of repoRoot. The missing path is read from task.missingPath
// (a string). Matching is by exact basename; the .git directory is skipped.
// Returns one of:
//   {status:'resolved', target}            exactly one file shares the basename
//   {status:'draft-against-repo', note}    zero or several files share the basename
//   {status:'uninterpretable'}             missing path is not a non-empty string
// Filesystem errors propagate to the caller. No timers, no model, no environment reads.

const fs = require('node:fs');
const path = require('node:path');

function collectByBasename(dir, base, root, out) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '.git') continue;
      collectByBasename(full, base, root, out);
    } else if (entry.isFile() && entry.name === base) {
      out.push(path.relative(root, full).split(path.sep).join('/'));
    }
  }
  return out;
}

function resolveMissingPremise(task, repoRoot) {
  const missing = task && typeof task === 'object' ? task.missingPath : undefined;
  if (typeof missing !== 'string' || missing.trim() === '') {
    return { status: 'uninterpretable' };
  }
  const base = path.basename(missing.trim());
  if (base === '' || base === '.' || base === '..') {
    return { status: 'uninterpretable' };
  }
  const matches = collectByBasename(repoRoot, base, repoRoot, []).sort();
  if (matches.length === 1) {
    return { status: 'resolved', target: matches[0] };
  }
  if (matches.length === 0) {
    return { status: 'draft-against-repo', note: `no file named ${base} was found under the repo root` };
  }
  return {
    status: 'draft-against-repo',
    note: `${matches.length} files named ${base} were found: ${matches.join(', ')}`,
  };
}

module.exports = { resolveMissingPremise };
