'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.AGENT_MANAGER_REPO_ROOT = process.env.AGENT_MANAGER_REPO_ROOT || process.cwd();

// Test the pre-implement guard's revise handling by directly testing the guard's behavior
// This verifies that revise is returned (not blocked) on first attempt, and that the
// local-draft flow would re-plan instead of sending an empty draft to review.
const { planTargetGuard } = require('./plan-target-guard.js');

function tmpRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-manager-revise-test-'));
  fs.writeFileSync(path.join(dir, 'README.md'), '# Test Repo\n');
  return dir;
}

test('planTargetGuard returns revise (not blocked) on first attempt with missing target', () => {
  const repo = tmpRepo();
  const task = { title: 'Edit missing file', revisionCount: 0 };
  const planText = 'Edit `src/nonexistent-file-for-revise-test.js` to add a function.';
  
  const result = planTargetGuard(task, planText, repo, ['src']);
  
  // Should return revise, not blocked
  assert.equal(result.blocked, false, 'should not be blocked on first attempt');
  assert.ok(result.revise, 'should return revise outcome');
  assert.equal(result.revise.revisionCount, 1, 'revise should include revisionCount: 1');
  assert.match(result.revise.feedback, /plan cites missing-file target\(s\):/);
  assert.match(result.revise.feedback, /src\/nonexistent-file-for-revise-test\.js/);
  
  fs.rmSync(repo, { recursive: true, force: true });
});

test('planTargetGuard blocks on second attempt with same missing target', () => {
  const repo = tmpRepo();
  const task = { title: 'Edit missing file', revisionCount: 1 };
  const planText = 'Edit `src/nonexistent-file-for-revise-test.js` to add a function.';
  
  const result = planTargetGuard(task, planText, repo, ['src']);
  
  // Should block on second attempt
  assert.equal(result.blocked, true, 'should be blocked on second attempt');
  assert.equal(result.revise, undefined, 'should not return revise on second attempt');
  
  fs.rmSync(repo, { recursive: true, force: true });
});

test('planTargetGuard does not revise when revisionCount is already at cap', () => {
  const repo = tmpRepo();
  const task = { title: 'Edit missing file', revisionCount: 5 };
  const planText = 'Edit `src/nonexistent-file-for-revise-test.js` to add a function.';
  
  const result = planTargetGuard(task, planText, repo, ['src']);
  
  // Should block, not revise
  assert.equal(result.blocked, true, 'should be blocked when revisionCount is high');
  assert.equal(result.revise, undefined, 'should not return revise when at cap');
  
  fs.rmSync(repo, { recursive: true, force: true });
});

test('planTargetGuard does not revise for existing targets', () => {
  const repo = tmpRepo();
  const task = { title: 'Edit existing file', revisionCount: 0 };
  const planText = 'Edit `README.md` to add a section.';
  
  const result = planTargetGuard(task, planText, repo, ['src']);
  
  // Should not revise or block
  assert.equal(result.blocked, false, 'should not be blocked for existing file');
  assert.equal(result.revise, undefined, 'should not revise for existing file');
  
  fs.rmSync(repo, { recursive: true, force: true });
});

test('planTargetGuard revise feedback includes actionable suggestions', () => {
  const repo = tmpRepo();
  const task = { title: 'Edit missing file', revisionCount: 0 };
  const planText = 'Edit `src/new-module.js` to add a function.';
  
  const result = planTargetGuard(task, planText, repo, ['src']);
  
  assert.ok(result.revise, 'should revise for missing modify target');
  // Feedback should suggest marking as create target or correcting path
  assert.match(result.revise.feedback, /mark as a create target/);
  assert.match(result.revise.feedback, /or correct the path/);
  
  fs.rmSync(repo, { recursive: true, force: true });
});
