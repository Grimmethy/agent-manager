'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
// apply-task.js calls ensureRegistered() at load, which needs a consumer repo root. Point it
// at a throwaway temp directory so the test never reads or writes a real repository.
if (!process.env.AGENT_MANAGER_REPO_ROOT) {
  const fakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-task-root-test-'));
  fs.mkdirSync(path.join(fakeRoot, '.git'));
  process.env.AGENT_MANAGER_REPO_ROOT = fakeRoot;
}
const { recordApplyOutcome } = require('./apply-task.js');
const { getRepoApplyHold, clearRepoApplyHold } = require('./lib/repo-apply-hold.js');

test('dirty-clone path with a task that has no id stores an unattributable writer', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-dirty-hold-test-'));
  fs.mkdirSync(path.join(repo, '.git'));
  try {
    const outcome = recordApplyOutcome({}, {
      succeeded: false,
      reason: 'apply clone is dirty',
      dirtyFiles: ['runtime.json'],
      applyRepoRoot: repo,
    });
    assert.equal(outcome, 'apply-held');
    const hold = getRepoApplyHold(repo);
    assert.ok(hold, 'a hold record was written');
    assert.match(hold.writer, /^unattributable:/);
  } finally {
    clearRepoApplyHold(repo);
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
