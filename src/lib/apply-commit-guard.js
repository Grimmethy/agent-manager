'use strict';

// Commit-boundary guard for the apply step (2026-12-13). apply-task.js stages the reviewed diff's files by name, but `git commit` takes the WHOLE
// index: anything already staged in the apply copy (left by an earlier partial apply) rode into the pushed agent/<id> branch although the review
// never saw it (pipeline-ops FF-3 branch bbd31848: 2 reviewed files, 4 pushed). So after the add, the staged names are compared with the reviewed
// list; extras are moved into a labelled stash (never deleted) and the apply fails with their names in the reason and in the apply log.

const { unquoteGitPath } = require('../apply-adhoc-diff.js');

function norm(p) { return unquoteGitPath(String(p)).replace(/^\.\//, ''); }

function stamp() { return new Date().toISOString(); }

// Returns null when the index holds exactly the reviewed files (or the runner cannot report its index), else { extras, label, reason }.
function refuseUnreviewedStaged({ gitRunner, filesToAdd, task }) {
  if (!gitRunner || typeof gitRunner.stagedFiles !== 'function') return null;
  let staged;
  try { staged = gitRunner.stagedFiles(); } catch (e) {
    return { extras: [], label: null, reason: `apply refused: could not read the staged file list to compare it with the reviewed diff (${e.message})` };
  }
  if (!Array.isArray(staged)) return null;
  const allowed = new Set(filesToAdd.map(norm));
  const extras = staged.map(norm).filter((f) => !allowed.has(f));
  if (extras.length === 0) return null;
  const label = `agent-manager unreviewed-staged quarantine ${task.id} ${stamp()}`;
  let where;
  try {
    gitRunner.quarantinePaths(extras, label);
    where = `moved to the labelled stash "${label}" (git stash list; nothing deleted)`;
  } catch (e) {
    where = `COULD NOT be quarantined (${e.message}); left in place`;
  }
  const reason = `apply refused: ${extras.length} staged file(s) are not in the reviewed diff (${extras.join(', ')}); ${where}. Reviewed files: ${filesToAdd.join(', ')}`;
  console.error(`[apply-task] ${task.id}: ${reason}`);
  return { extras, label, reason };
}

// After a failed artifact write: whatever the partial write left in the apply copy goes into one labelled stash so the next apply starts clean.
function quarantinePartialWrites({ gitRunner, task }) {
  if (!gitRunner || typeof gitRunner.quarantineWorkingTree !== 'function') return null;
  const label = `agent-manager failed-apply quarantine ${task.id} ${stamp()}`;
  try {
    const done = gitRunner.quarantineWorkingTree(label);
    if (done) console.error(`[apply-task] ${task.id}: apply failed after writing; partial writes moved to the labelled stash "${label}" (nothing deleted)`);
    return done;
  } catch (e) {
    console.error(`[apply-task] ${task.id}: could not quarantine the partial writes (${e.message}); left for the next apply's own quarantine`);
    return null;
  }
}

module.exports = { refuseUnreviewedStaged, quarantinePartialWrites };
