'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { execFileSync } = require('child_process');

// Same seam as src/local-draft-plan-skip.test.js: principles off, repo root pointed at this checkout.
process.env.AGENT_MANAGER_PRINCIPLES = 'false';
process.env.AGENT_MANAGER_REPO_ROOT = process.env.AGENT_MANAGER_REPO_ROOT || process.cwd();

// Fresh HOME and state paths so nothing reads or writes the real machine state.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-path-home-'));
process.env.HOME = tmpHome;
process.env.AGENT_MANAGER_STATE_DIR = path.join(tmpHome, 'state');

// Fake transport: any attempt to reach the local Ollama endpoint fails the test.
const realConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  const port = typeof args[0] === 'object' && args[0] !== null ? args[0].port : args[0];
  if (Number(port) === 11434) throw new Error('fake transport: 127.0.0.1:11434 must not be reached');
  return realConnect.apply(this, args);
};

const { runPlanPathStage } = require('../src/local-draft.js');

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-path-repo-'));
  const files = ['src/alpha.js', 'src/kit.js', 'src/dup/shared.js', 'src/dup2/shared.js'];
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), '// fixture\n');
  }
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['add', '-A'], { cwd: dir });
  return dir;
}

function makeTask() {
  return { id: 'plan-path-stage-test', source: 'adhoc', title: 'test', promptContext: {}, history: [] };
}

test('create-marked new file reaches executing with no human-decision entry', () => {
  const repo = makeRepo();
  const task = makeTask();
  const result = runPlanPathStage(task, 'Create `src/newthing.js` with a helper.', repo);
  assert.equal(result, null);
  assert.equal(task.history.some((e) => e.stage === 'blocked'), false);
  const r = task.planPathResolutions.find((x) => x.path === 'src/newthing.js');
  assert.equal(r.action, 'create-marked');
});

test('exact tracked path is existing', () => {
  const repo = makeRepo();
  const task = makeTask();
  const result = runPlanPathStage(task, 'In `src/alpha.js`, add a function.', repo);
  assert.equal(result, null);
  assert.deepEqual(task.planPathResolutions.map((r) => r.action), ['existing']);
});

test('single basename match is corrected with from and to', () => {
  const repo = makeRepo();
  const task = makeTask();
  const result = runPlanPathStage(task, 'In `lib/alpha.js`, add a function.', repo);
  assert.equal(result, null);
  const r = task.planPathResolutions[0];
  assert.equal(r.action, 'corrected');
  assert.equal(r.from, 'lib/alpha.js');
  assert.equal(r.to, 'src/alpha.js');
});

test('edit-distance-1 match is corrected-typo and not blocked', () => {
  const repo = makeRepo();
  const task = makeTask();
  const result = runPlanPathStage(task, 'In `src/alphx.js`, add a function.', repo);
  assert.equal(result, null);
  const r = task.planPathResolutions[0];
  assert.equal(r.action, 'corrected-typo');
  assert.equal(r.to, 'src/alpha.js');
});

test('unmarked new file is created-by-default and not blocked', () => {
  const repo = makeRepo();
  const task = makeTask();
  const result = runPlanPathStage(task, 'In `src/brandnew.js`, add a function.', repo);
  assert.equal(result, null);
  assert.equal(task.planPathResolutions[0].action, 'created-by-default');
});

test('two basename matches block with both candidates in the reason', () => {
  const repo = makeRepo();
  const task = makeTask();
  const result = runPlanPathStage(task, 'In `lib/shared.js`, add a function.', repo);
  assert.ok(result && result.blocked === true);
  assert.match(result.reason, /plan cites missing-file target\(s\)/);
  assert.match(result.reason, /src\/dup\/shared\.js/);
  assert.match(result.reason, /src\/dup2\/shared\.js/);
});

test('forced git ls-files failure records an error entry and is not blocked', () => {
  // A directory outside any git repo makes `git ls-files` fail.
  const notRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-path-norepo-'));
  const task = makeTask();
  const result = runPlanPathStage(task, 'In `src/alpha.js`, add a function.', notRepo);
  assert.equal(result, null);
  const err = task.planPathResolutions.find((r) => r.kind === 'error');
  assert.ok(err, 'expected an error entry on task.planPathResolutions');
  assert.equal(err.stage, 'git-ls-files');
});

test.after(() => {
  net.Socket.prototype.connect = realConnect;
});
