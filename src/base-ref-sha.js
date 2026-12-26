'use strict';

// base-ref-sha.js -- reads the sha of origin/<mainBranch> straight from the repo's .git directory. No git process, no timers.
// Returns the 40- or 64-hex sha, or null on any failure (missing ref, malformed sha, .git as a file, unreadable file).

const fs = require('fs');
const path = require('path');

const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

// Scans .git/packed-refs for `<sha> refs/remotes/origin/<mainBranch>`, skipping the '#' header and '^' peeled lines.
function shaFromPackedRefs(packedFile, refName) {
  let text;
  try { text = fs.readFileSync(packedFile, 'utf8'); } catch { return null; }
  const suffix = ` ${refName}`;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (!line || line[0] === '#' || line[0] === '^') continue;
    if (line.endsWith(suffix)) return line.slice(0, line.length - suffix.length).trim();
  }
  return null;
}

function readBaseSha(repoDir, mainBranch) {
  try {
    const gitDir = path.join(repoDir, '.git');
    if (!fs.statSync(gitDir).isDirectory()) return null;   // .git as a file (worktree, submodule) is not handled here
    const refName = `refs/remotes/origin/${mainBranch}`;
    let sha;
    try {
      sha = fs.readFileSync(path.join(gitDir, refName), 'utf8').trim();
    } catch (e) {
      if (!e || e.code !== 'ENOENT') return null;          // unreadable (EISDIR, EACCES, ...) is not a missing ref
      sha = shaFromPackedRefs(path.join(gitDir, 'packed-refs'), refName);
      if (sha === null) return null;
    }
    return SHA_RE.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

module.exports = { readBaseSha };
