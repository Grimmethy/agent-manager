'use strict';
// fetchBranches on the real adapter, driven against a local bare origin (no network).
const { test, after } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRealGitRunner } = require('../src/git-runner.js');

const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function git(cwd, args) {
  return execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { cwd, stdio: 'pipe', encoding: 'utf8' });
}

// Bare origin with main, agent/a and agent/b; returns the clone's path.
function makeClone() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'fetch-branches-'));
  dirs.push(base);
  const bare = path.join(base, 'origin.git');
  const seed = path.join(base, 'seed');
  const work = path.join(base, 'work');
  git(base, ['init', '-q', '--bare', bare]);
  git(bare, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  git(base, ['init', '-q', seed]);
  fs.writeFileSync(path.join(seed, 'README.md'), 'x\n');
  git(seed, ['add', 'README.md']);
  git(seed, ['commit', '-q', '-m', 'init']);
  git(seed, ['branch', '-M', 'main']);
  git(seed, ['branch', 'agent/a']);
  git(seed, ['branch', 'agent/b']);
  git(seed, ['remote', 'add', 'origin', bare]);
  git(seed, ['push', '-q', 'origin', 'main', 'agent/a', 'agent/b']);
  git(base, ['clone', '-q', bare, work]);
  return work;
}

// Real git underneath, but every exec call is recorded so the test can inspect the fetch call.
function recordingExec(calls, failFetch = false) {
  return (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    if (failFetch && args[0] === 'fetch') throw new Error('simulated fetch failure');
    return execFileSync(cmd, args, opts);
  };
}

test('fetchBranches is exposed on the real adapter', () => {
  const work = makeClone();
  const runner = createRealGitRunner(work);
  assert.equal(typeof runner.fetchBranches, 'function');
});

test('every listed branch that exists maps to true', async () => {
  const work = makeClone();
  const runner = createRealGitRunner(work);
  const m = await runner.fetchBranches(work, ['agent/a', 'agent/b'], 30000);
  assert.ok(m instanceof Map);
  assert.equal(m.get('agent/a'), true);
  assert.equal(m.get('agent/b'), true);
});

test('fail-closed: one missing ref marks every listed branch false', async () => {
  const work = makeClone();
  const runner = createRealGitRunner(work);
  const m = await runner.fetchBranches(work, ['agent/a', 'agent/does-not-exist'], 30000);
  assert.equal(m.get('agent/a'), false);
  assert.equal(m.get('agent/does-not-exist'), false);
});

test('a failing exec resolves (does not reject) with every branch false', async () => {
  const work = makeClone();
  const calls = [];
  const runner = createRealGitRunner(work, { exec: recordingExec(calls, true) });
  const m = await runner.fetchBranches(work, ['agent/a', 'agent/b'], 30000);
  assert.equal(m.get('agent/a'), false);
  assert.equal(m.get('agent/b'), false);
});

test('timeoutMs is required: undefined, 0, -1 and NaN reject with TypeError and make no exec call', async () => {
  const work = makeClone();
  const calls = [];
  const runner = createRealGitRunner(work, { exec: recordingExec(calls) });
  calls.length = 0;
  for (const bad of [undefined, 0, -1, NaN]) {
    await assert.rejects(() => runner.fetchBranches(work, ['agent/a'], bad), TypeError);
  }
  assert.equal(calls.length, 0);
});

test('one call makes exactly one git fetch with the branches and the timeout', async () => {
  const work = makeClone();
  const calls = [];
  const runner = createRealGitRunner(work, { exec: recordingExec(calls) });
  calls.length = 0;
  const m = await runner.fetchBranches(work, ['agent/a', 'agent/b'], 1234);
  const fetchCalls = calls.filter((c) => c.args[0] === 'fetch');
  assert.equal(fetchCalls.length, 1);
  assert.deepEqual(fetchCalls[0].args, ['fetch', 'origin', 'agent/a', 'agent/b']);
  assert.equal(fetchCalls[0].opts.timeout, 1234);
  assert.equal(m.get('agent/a'), true);
  assert.equal(m.get('agent/b'), true);
});

test('an empty list returns an empty Map with no exec call', async () => {
  const work = makeClone();
  const calls = [];
  const runner = createRealGitRunner(work, { exec: recordingExec(calls) });
  calls.length = 0;
  const m = await runner.fetchBranches(work, [], 30000);
  assert.ok(m instanceof Map);
  assert.equal(m.size, 0);
  assert.equal(calls.length, 0);
});

test('a branch name starting with - rejects with TypeError', async () => {
  const work = makeClone();
  const runner = createRealGitRunner(work);
  await assert.rejects(() => runner.fetchBranches(work, ['--upload-pack=x'], 30000), TypeError);
});

test('a repoRoot that differs from the runner root rejects', async () => {
  const work = makeClone();
  const other = makeClone();
  const runner = createRealGitRunner(work);
  await assert.rejects(() => runner.fetchBranches(other, ['agent/a'], 30000));
});
