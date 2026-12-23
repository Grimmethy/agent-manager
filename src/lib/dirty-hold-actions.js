'use strict';

// Action handlers for the dirty-repo dashboard card. Each runs only when a person presses
// the matching button; there are no timers or polling. All labels and messages are fixed
// constants, and nothing takes typed input. Stash preserves the files in git's stash list.

const { execFileSync } = require('child_process');
const path = require('path');
const { getRepoApplyHold, clearRepoApplyHold } = require('./repo-apply-hold.js');
const { releaseDirtyCloneBlocks } = require('../dirty-clone-release.js');

const STASH_LABEL = 'agent-manager: dirty apply clone (FF-7)';
const COMMIT_MESSAGE = 'agent-manager: commit dirty apply clone files (FF-7)';

function git(repo, args) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

// Stashes every dirty file (tracked and untracked). The hold is cleared only after git
// succeeds; if git throws, the error propagates and the hold stays in place.
function stashDirtyFiles(repo) {
  git(repo, ['stash', 'push', '--include-untracked', '-m', STASH_LABEL]);
  clearRepoApplyHold(repo);
  return { ok: true, action: 'stash', label: STASH_LABEL };
}

function isSafeRelative(file) {
  if (typeof file !== 'string' || file === '' || path.isAbsolute(file)) return false;
  return !path.normalize(file).split(path.sep).includes('..');
}

// Stages exactly the hold's files and commits them with a fixed message. The hold is
// cleared only after the commit succeeds. An empty or missing hold is a no-op.
function commitDirtyFiles(repo) {
  const hold = getRepoApplyHold(repo);
  const files = hold && Array.isArray(hold.files) ? hold.files : [];
  if (files.length === 0) return { ok: true, action: 'commit', committed: false, reason: 'no files in hold' };
  for (const file of files) {
    if (!isSafeRelative(file)) throw new Error(`refusing to stage path outside the repo: ${file}`);
  }
  git(repo, ['add', '-A', '--', ...files]);
  git(repo, ['commit', '-m', COMMIT_MESSAGE, '--', ...files]);
  clearRepoApplyHold(repo);
  return { ok: true, action: 'commit', committed: true, message: COMMIT_MESSAGE, files };
}

// Delegates to releaseDirtyCloneBlocks(repo, deps); deps are injected by the caller.
function requeueBlocked(repo, deps) {
  return releaseDirtyCloneBlocks(repo, deps);
}

module.exports = { stashDirtyFiles, commitDirtyFiles, requeueBlocked, STASH_LABEL, COMMIT_MESSAGE };
