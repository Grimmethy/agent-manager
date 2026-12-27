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

test('fetchBranches is exposed on the real adapter', () => {
  const work = makeClone();
  const runner = createRealGitRunner(work);
  assert.equal(typeof runner.fetchBranches, 'function');
});

test('every listed branch that exists maps to true', () => {
  const work = makeClone();
  const runner = createRealGitRunner(work);
  const m = runner.fetchBranches(work, ['agent/a', 'agent/b'], 30000);
  assert.ok(m instanceof Map);
  assert.equal(m.get('agent/a'), true);
  assert.equal(m.get('agent/b'), true);
});

test('fail-closed: one missing ref marks every listed branch false', () => {
  const work = makeClone();
  const runner = createRealGitRunner(work);
  const m = runner.fetchBranches(work, ['agent/a', 'agent/does-not-exist'], 30000);
  assert.equal(m.get('agent/a'), false);
  assert.equal(m.get('agent/does-not-exist'), false);
});

test('an empty list returns an empty Map', () => {
  const work = makeClone();
  const runner = createRealGitRunner(work);
  const m = runner.fetchBranches(work, [], 30000);
  assert.ok(m instanceof Map);
  assert.equal(m.size, 0);
});

test('a batch of existing branches completes in under 3 seconds on the fixture', () => {
  const work = makeClone();
  const runner = createRealGitRunner(work);
  const start = Date.now();
  runner.fetchBranches(work, ['agent/a', 'agent/b'], 30000);
  assert.ok(Date.now() - start < 3000);
});

test('a repoRoot that differs from the runner root throws', () => {
  const work = makeClone();
  const runner = createRealGitRunner(work);
  assert.throws(() => runner.fetchBranches(os.tmpdir(), ['agent/a'], 30000), /does not match/);
});

// Advances origin's agent/a past the clone's remote-tracking ref, so a real fetch would visibly change origin/agent/a.
function advanceOriginAgentA(work) {
  const bare = git(work, ['remote', 'get-url', 'origin']).trim();
  const pusher = path.join(path.dirname(work), 'pusher');
  git(path.dirname(work), ['clone', '-q', bare, pusher]);
  git(pusher, ['checkout', '-q', '-B', 'agent/a', 'origin/agent/a']);
  fs.writeFileSync(path.join(pusher, 'NEW.md'), 'y\n');
  git(pusher, ['add', 'NEW.md']);
  git(pusher, ['commit', '-q', '-m', 'advance']);
  git(pusher, ['push', '-q', 'origin', 'agent/a']);
}

function remoteSha(work, name) {
  return git(work, ['rev-parse', `refs/remotes/origin/${name}`]).trim();
}

test('a valid timeoutMs does run the fetch (control for the guard cases)', () => {
  const work = makeClone();
  const before = remoteSha(work, 'agent/a');
  advanceOriginAgentA(work);
  const m = createRealGitRunner(work).fetchBranches(work, ['agent/a'], 30000);
  assert.equal(m.get('agent/a'), true);
  assert.notEqual(remoteSha(work, 'agent/a'), before);
});

for (const [label, value] of [
  ['omitted', undefined], ['0', 0], ['-1', -1], ['NaN', NaN], ['Infinity', Infinity], ['the string 5000', '5000'],
]) {
  test(`timeoutMs ${label} is rejected with TypeError before any fetch`, () => {
    const work = makeClone();
    const before = remoteSha(work, 'agent/a');
    advanceOriginAgentA(work);
    const runner = createRealGitRunner(work);
    assert.throws(() => runner.fetchBranches(work, ['agent/a'], value), TypeError);
    assert.equal(remoteSha(work, 'agent/a'), before);
  });
}
