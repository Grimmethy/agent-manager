'use strict';

// Outside-repo path helpers (step 1 of 4). Nothing calls these yet; the next piece of the chain does.
// isAbsoluteOutsideRepo: true when p is an absolute path that is neither repoRoot itself nor inside it.
// isPresentOnDisk: true only when fs.existsSync confirms the path; any error or non-text input gives false.

const path = require('node:path');
const fs = require('node:fs');

function isAbsoluteOutsideRepo(p, repoRoot) {
  if (typeof p !== 'string' || typeof repoRoot !== 'string') return false;
  if (!path.isAbsolute(p) || !path.isAbsolute(repoRoot)) return false;
  const rel = path.relative(repoRoot, p);
  if (rel === '') return false;
  if (path.isAbsolute(rel)) return true;
  if (rel === '..' || rel.startsWith('..' + path.sep)) return true;
  return false;
}

function isPresentOnDisk(p) {
  if (typeof p !== 'string') return false;
  try {
    return fs.existsSync(p);
  } catch (_err) {
    return false;
  }
}

module.exports = { isAbsoluteOutsideRepo, isPresentOnDisk };
