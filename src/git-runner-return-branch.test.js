'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// The return-to-start-branch wrapper (withReturnToStartBranch in src/git-runner.js) around retryPushAfterRebase.
// Every case runs real git in fresh temp repos under os.tmpdir(), with a local bare repo as origin. No network, no real checkout touched.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createRealGitRunner } = require('./git-runner.js');

const g = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
const mk = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function setup() {
  const origin = mk('rtsb-origin-');
  g(origin, 'init', '-q', '--bare', '-b', 'main');
  const work = mk('rtsb-work-');
  g(work, 'init', '-q', '-b', 'main');
  g(work, 'config', 'user.email', 't@x');
  g(work, 'config', 'user.name', 'T');
  fs.writeFileSync(path.join(work, 'a.txt'), 'a\n');
  g(work, 'add', '.');
  g(work, 'commit', '-q', '-m', 'init');
  g(work, 'remote', 'add', 'origin', origin);
  g(work, 'push', '-q', '-u', 'origin', 'main');
  return { origin, work };
}

function captureErrors(fn) {
  const logs = [];
  const orig = console.error;
  console.error = (...m) => logs.push(m.join(' '));
  try { fn(); } finally { console.error = orig; }
  return logs;
}

test('conflicting rebase: aborts, returns an agent/ branch to main, keeps the side branch', () => {
  const { origin, work } = setup();
  g(work, 'checkout', '-q', '-b', 'agent/x');
  fs.writeFileSync(path.join(work, 'a.txt'), 'local\n');
  g(work, 'commit', '-qam', 'local');
  // origin gets a conflicting agent/x built from main
  const other = mk('rtsb-other-');
  execFileSync('git', ['clone', '-q', origin, other], { stdio: 'pipe' });
  g(other, 'config', 'user.email', 't@x');
  g(other, 'config', 'user.name', 'T');
  g(other, 'checkout', '-q', '-b', 'agent/x');
  fs.writeFileSync(path.join(other, 'a.txt'), 'remote\n');
  g(other, 'commit', '-qam', 'remote');
  g(other, 'push', '-q', 'origin', 'agent/x');

  const pushed = createRealGitRunner(work).retryPushAfterRebase('agent/x', 1);
  assert.equal(pushed, false);
  assert.equal(g(work, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  assert.ok(g(work, 'rev-parse', '--verify', 'agent/x'));
});

test('uncommitted file: tree stays on the side branch and the report names it', () => {
  const { work } = setup();
  g(work, 'checkout', '-q', '-b', 'agent/y');
  fs.writeFileSync(path.join(work, 'a.txt'), 'y\n');
  g(work, 'commit', '-qam', 'y');
  g(work, 'push', '-q', '-u', 'origin', 'agent/y');
  fs.writeFileSync(path.join(work, 'junk.txt'), 'dirty\n');
  const logs = captureErrors(() => createRealGitRunner(work).retryPushAfterRebase('agent/y', 1));
  assert.equal(fs.readFileSync(path.join(work, 'junk.txt'), 'utf8'), 'dirty\n');
  assert.equal(g(work, 'rev-parse', '--abbrev-ref', 'HEAD'), 'agent/y');
  assert.ok(logs.some((l) => l.includes('uncommitted changes on agent/y')), logs.join('\n'));
});

test('missing start branch: reported, not created, nothing forced', () => {
  const { work } = setup();
  g(work, 'checkout', '-q', '-b', 'side');
  const runner = createRealGitRunner(work);
  const logs = captureErrors(() => {
    runner._withReturnToStartBranch(() => {
      g(work, 'checkout', '-q', 'main');
      g(work, 'branch', '-D', 'side');
    });
  });
  assert.equal(g(work, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  assert.throws(() => g(work, 'rev-parse', '--verify', '--quiet', 'refs/heads/side'));
  assert.ok(logs.some((l) => l.includes('could not return to side')), logs.join('\n'));
});

test('failed return: the stuck line names the repo and the side branch, and is logged', () => {
  const { work } = setup();
  g(work, 'checkout', '-q', '-b', 'agent/z');
  const runner = createRealGitRunner(work);
  const logs = captureErrors(() => {
    runner._withReturnToStartBranch(() => {
      g(work, 'branch', '-m', 'main', 'renamed');
      g(work, 'remote', 'remove', 'origin'); // no origin/main to DWIM a tracking branch from, so checkout main really fails
    });
  });
  const line = `checkout stuck on ${work}: agent/z`;
  assert.equal(runner.checkoutStuck(), line);
  assert.ok(logs.some((l) => l === line), logs.join('\n'));
  assert.equal(g(work, 'rev-parse', '--abbrev-ref', 'HEAD'), 'agent/z');
});

test('retryPushAfterRebase: pushes the side branch, returns true and leaves HEAD on main', () => {
  const { work } = setup();
  g(work, 'checkout', '-q', '-b', 'agent/ok');
  fs.writeFileSync(path.join(work, 'ok.txt'), 'ok\n');
  g(work, 'add', '.');
  g(work, 'commit', '-q', '-m', 'ok');
  g(work, 'push', '-q', '-u', 'origin', 'agent/ok');
  const pushed = createRealGitRunner(work).retryPushAfterRebase('agent/ok', 1);
  assert.equal(pushed, true);
  assert.equal(g(work, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
});

test('_withReturnToStartBranch: restores main and rethrows when the callback throws', () => {
  const { work } = setup();
  g(work, 'checkout', '-q', '-b', 'agent/boom');
  const runner = createRealGitRunner(work);
  assert.throws(() => runner._withReturnToStartBranch(() => { throw new Error('boom'); }), /boom/);
  assert.equal(g(work, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
});

test('_withReturnToStartBranch: a no-op callback logs no return or dirty-tree line', () => {
  const { work } = setup();
  const runner = createRealGitRunner(work);
  let result;
  const logs = captureErrors(() => { result = runner._withReturnToStartBranch(() => 'noop'); });
  assert.equal(result, 'noop');
  const bad = logs.filter((l) => l.includes('could not return to') || l.includes('uncommitted changes'));
  assert.equal(bad.length, 0, logs.join('\n'));
});
