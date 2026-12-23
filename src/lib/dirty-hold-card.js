'use strict';

// Data reader for the dirty-repo dashboard card. Lists every registered project whose repo
// apply hold has reason 'unattributable-dirt'. Reads one small hold file per project repo
// on each call; no timers, polling or filesystem scans. Writes nothing.

const { listProjects } = require('../chat-projects.js');
const { getRepoApplyHold } = require('./repo-apply-hold.js');

// Returns one entry per matching repo: { repo, files, writer, at }. A repo whose hold file
// cannot be read or parsed (e.g. corrupt JSON) is returned as { repo, error } so the failure
// stays visible, and does not hide the other matches.
function listDirtyHolds({ registryPath, activeRepoRoot } = {}) {
  const out = [];
  for (const project of listProjects({ registryPath, activeRepoRoot })) {
    const repo = project.repoRoot;
    let hold;
    try {
      hold = getRepoApplyHold(repo);
    } catch (err) {
      out.push({ repo, error: err && err.message ? err.message : String(err) });
      continue;
    }
    if (!hold || hold.reason !== 'unattributable-dirt') continue;
    out.push({ repo, files: hold.files, writer: hold.lastWriter ?? null, at: hold.at });
  }
  return out;
}

module.exports = { listDirtyHolds };
