'use strict';

// Repo-level apply hold: a single record per repo that marks the repo's apply stage as
// held. The record is written through writeJsonAtomicSync (src/atomic-write.js), the same
// atomic path used by src/apply-checkpoint.js. It lives inside the repo's .git directory so
// it is never picked up by `git status`. No timers, polling, or watchers.

const fs = require('fs');
const path = require('path');
const { writeJsonAtomicSync } = require('../atomic-write.js');

function holdFile(repo) {
  return path.join(repo, '.git', 'agent-manager-repo-apply-hold.json');
}

// Returns the stored hold record, or null when no hold exists. Read or parse errors other
// than a missing file propagate, so a corrupt record is never mistaken for "no hold".
function getRepoApplyHold(repo) {
  let raw;
  try {
    raw = fs.readFileSync(holdFile(repo), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  return JSON.parse(raw);
}

// Records a hold for the repo. If a hold already exists it is returned unchanged and no
// write is performed. The `lastWriter` field (optional) is a map of file path -> writer
// identity (process name or session id); it is stored per-file for traceability. The `hold`
// field (optional) is the human-readable hold text (fix lines, alternatives); it is stored as
// null when absent. A record written before this field existed has no `hold` key until cleared.
function setRepoApplyHold(repo, { reason, files, at, lastWriter, hold } = {}) {
  const existing = getRepoApplyHold(repo);
  if (existing) return existing;
  const record = {
    reason,
    files,
    at: at === undefined ? new Date().toISOString() : at,
    lastWriter: lastWriter || null,
    hold: hold || null,
  };
  writeJsonAtomicSync(holdFile(repo), record);
  return record;
}

// Removes the repo's hold. Missing record is not an error.
function clearRepoApplyHold(repo) {
  try {
    fs.unlinkSync(holdFile(repo));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

module.exports = { setRepoApplyHold, clearRepoApplyHold, getRepoApplyHold };
