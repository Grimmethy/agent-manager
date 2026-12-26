'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Set HOME and state paths to temp dirs so the guard runs in isolation.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-manager-create-gate-test-'));
process.env.HOME = tmpHome;
process.env.AGENT_MANAGER_REPO_ROOT = tmpHome;
process.env.PIPELINE_DIR = path.join(tmpHome, 'pipeline');
process.env.INSTANCES_DIR = path.join(tmpHome, 'instances');

const { planTargetGuard } = require('./plan-target-guard.js');

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-manager-create-gate-repo-'));
  fs.writeFileSync(path.join(dir, 'README.md'), '# Test Repo\n');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'existing.js'), '// existing\n');
  return dir;
}

test('a create-marked non-existent target is not blocked (create <path>)', () => {
  const repo = makeRepo();
  const task = { title: 'Add new module', revisionCount: 0 };
  const planText = 'Create `src/new-module.js` to add a new utility function.';
  const result = planTargetGuard(task, planText, repo, ['src']);
  assert.equal(result.blocked, false, 'create-marked target must not be blocked');
  fs.rmSync(repo, { recursive: true, force: true });
});

test('a mark-as-create non-existent target is not blocked', () => {
  const repo = makeRepo();
  const task = { title: 'Add new module', revisionCount: 0 };
  const planText = 'Mark `src/another-new.js` as create. Then edit README.md.';
  const result = planTargetGuard(task, planText, repo, ['src']);
  assert.equal(result.blocked, false, 'mark-as-create target must not be blocked');
  fs.rmSync(repo, { recursive: true, force: true });
});

test('an unmarked non-existent target is blocked with actionable text', () => {
  const repo = makeRepo();
  // Use revisionCount: 1 to get the actual block (revisionCount: 0 returns revise feedback instead)
  const task = { title: 'Edit existing file', revisionCount: 1 };
  const planText = 'Edit `src/nonexistent-file.js` to add a function.';
  const result = planTargetGuard(task, planText, repo, ['src']);
  assert.equal(result.blocked, true, 'unmarked missing target must be blocked');
  const feedback = result.reason || '';
  assert.match(feedback, /mark as (a )?create target/, 'feedback must include mark-as-create instruction');
  assert.match(feedback, /or correct the path/, 'feedback must include correct-path instruction');
  fs.rmSync(repo, { recursive: true, force: true });
});

test('a create-marked existing file is not blocked', () => {
  const repo = makeRepo();
  const task = { title: 'Update module', revisionCount: 0 };
  const planText = 'Create `src/existing.js` to add a new utility function.';
  const result = planTargetGuard(task, planText, repo, ['src']);
  assert.equal(result.blocked, false, 'create-marked existing file must not be blocked');
  fs.rmSync(repo, { recursive: true, force: true });
});
