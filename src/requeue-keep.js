'use strict';

// Read-only capture of a branch's head and diff, plus a local keep ref that pins a commit so
// finished work stays reachable after a remote branch is deleted.

const { runGit } = require('./git-env.js');

const DIFF_MAX_BUFFER = 64 * 1024 * 1024;

function stepError(step, message, cause) {
  const err = new Error(`${step}: ${message}`);
  err.step = step;
  if (cause) err.cause = cause;
  return err;
}

// Returns { headCommit, diff }: the full commit id of the branch head, and the diff of that
// head against its merge base with `base`. Git errors propagate unchanged.
function captureBranchState(repoDir, branch, base) {
  const headCommit = runGit(['rev-parse', '--verify', `${branch}^{commit}`], repoDir).trim();
  const diff = runGit(['diff', `${base}...${headCommit}`], repoDir, { maxBuffer: DIFF_MAX_BUFFER });
  return { headCommit, diff };
}

// Creates refs/keep/<taskNumber> pointing at headCommit and reads it back.
// Returns the ref name. Throws an Error with .step set to 'write', 'read-back' or 'match'.
function writeKeepRef(repoDir, taskNumber, headCommit) {
  const ref = `refs/keep/${taskNumber}`;

  try {
    runGit(['update-ref', ref, headCommit], repoDir);
  } catch (err) {
    throw stepError('write', `could not write ${ref} -> ${headCommit}: ${err.message}`, err);
  }

  let readBack;
  try {
    readBack = runGit(['rev-parse', '--verify', ref], repoDir).trim();
  } catch (err) {
    throw stepError('read-back', `could not read ${ref} back: ${err.message}`, err);
  }

  if (readBack !== headCommit) {
    throw stepError('match', `${ref} resolves to ${readBack}, expected ${headCommit}`);
  }

  return ref;
}

module.exports = { captureBranchState, writeKeepRef };
