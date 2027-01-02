'use strict';

// Tests use temp git repos under the OS temp dir. They never touch a real live checkout:
// AGENT_MANAGER_LIVE_CHECKOUT is pointed at a fixture for each test.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
};

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

// origin (bare) <- seed (pushes) ; live = clone of origin.
function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'make-live-test-'));
  const origin = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  const live = path.join(root, 'live');
  git(root, 'init', '--bare', '-q', '-b', 'main', origin);
  git(root, 'init', '-q', '-b', 'main', seed);
  fs.writeFileSync(path.join(seed, 'a.txt'), 'one\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-q', '-m', 'one');
  git(seed, 'remote', 'add', 'origin', origin);
  git(seed, 'push', '-q', 'origin', 'main');
  git(root, 'clone', '-q', origin, live);
  return { root, origin, seed, live };
}

// Commits a new version of a.txt on origin and returns its sha (the newHead).
function advanceOrigin(fx, content) {
  fs.writeFileSync(path.join(fx.seed, 'a.txt'), content);
  git(fx.seed, 'commit', '-qam', content.trim());
  git(fx.seed, 'push', '-q', 'origin', 'main');
  return git(fx.seed, 'rev-parse', 'HEAD');
}

// Loads make-live.js fresh with the live checkout pointed at liveDir.
function loadHandler(liveDir) {
  process.env.AGENT_MANAGER_LIVE_CHECKOUT = liveDir;
  delete require.cache[require.resolve('./make-live.js')];
  return require('./make-live.js');
}

function mergeEvent(newHead) {
  return { payload: { repo: 'test', newHead, changedPaths: ['src/other.js'], restartNeeded: false } };
}

test('dirty live checkout is skipped and HEAD is unchanged', async () => {
  const fx = makeFixture();
  const newHead = advanceOrigin(fx, 'two\n');
  fs.writeFileSync(path.join(fx.live, 'a.txt'), 'local edit\n');
  const before = git(fx.live, 'rev-parse', 'HEAD');
  const { handleMergeNotice } = loadHandler(fx.live);
  const res = await handleMergeNotice(mergeEvent(newHead), process.env);
  assert.equal(res.action, 'skip');
  assert.equal(res.reason, 'checkout dirty');
  assert.equal(git(fx.live, 'rev-parse', 'HEAD'), before);
});

test('diverged live checkout is skipped and HEAD is unchanged', async () => {
  const fx = makeFixture();
  const newHead = advanceOrigin(fx, 'two\n');
  fs.writeFileSync(path.join(fx.live, 'local.txt'), 'local only\n');
  git(fx.live, 'add', '.');
  git(fx.live, 'commit', '-q', '-m', 'local commit');
  const before = git(fx.live, 'rev-parse', 'HEAD');
  const { handleMergeNotice } = loadHandler(fx.live);
  const res = await handleMergeNotice(mergeEvent(newHead), process.env);
  assert.equal(res.action, 'skip');
  assert.equal(res.reason, 'checkout diverged');
  assert.equal(git(fx.live, 'rev-parse', 'HEAD'), before);
});

test('clean checkout behind newHead fast-forwards and reports applied', async () => {
  const fx = makeFixture();
  const newHead = advanceOrigin(fx, 'two\n');
  const { handleMergeNotice } = loadHandler(fx.live);
  const res = await handleMergeNotice(mergeEvent(newHead), process.env);
  assert.equal(res.action, 'applied');
  assert.equal(git(fx.live, 'rev-parse', 'HEAD'), newHead);
});

test('git failure during checkout check is skipped, never applied', async () => {
  const fx = makeFixture();
  const newHead = advanceOrigin(fx, 'two\n');
  const missing = path.join(fx.root, 'missing-checkout');
  const { handleMergeNotice } = loadHandler(missing);
  const res = await handleMergeNotice(mergeEvent(newHead), process.env);
  assert.equal(res.action, 'skip');
  assert.equal(res.reason, 'checkout update failed');
});

test('dirty reason keeps at most five status lines', async () => {
  const fx = makeFixture();
  const newHead = advanceOrigin(fx, 'two\n');
  for (let i = 1; i <= 7; i++) fs.writeFileSync(path.join(fx.live, `f${i}.txt`), 'x\n');
  const { handleMergeNotice } = loadHandler(fx.live);
  const res = await handleMergeNotice(mergeEvent(newHead), process.env);
  assert.equal(res.action, 'skip');
  assert.equal(res.reason, 'checkout dirty');
  assert.equal(res.reasonDetail.split('; ').length, 5);
});

test('dirty reason is capped at 300 characters', async () => {
  const fx = makeFixture();
  const newHead = advanceOrigin(fx, 'two\n');
  for (let i = 1; i <= 7; i++) fs.writeFileSync(path.join(fx.live, `${'x'.repeat(90)}${i}.txt`), 'x\n');
  const { handleMergeNotice } = loadHandler(fx.live);
  const res = await handleMergeNotice(mergeEvent(newHead), process.env);
  assert.equal(res.action, 'skip');
  assert.equal(res.reason, 'checkout dirty');
  assert.equal(res.reasonDetail.length, 300);
});

test('restart notice names only the core pipeline plugin', async () => {
  const fx = makeFixture();
  const newHead = advanceOrigin(fx, 'two\n');
  const event = { payload: { repo: 'test', newHead, changedPaths: ['src/pipeline/x.js', 'docs/readme.md'], restartNeeded: true } };
  const { handleMergeNotice } = loadHandler(fx.live);
  const res = await handleMergeNotice(event, process.env);
  assert.equal(res.action, 'applied');
  assert.deepEqual(res.pluginsToRestart, ['pipeline']);
});

test('no plugins are reported for restart when restartNeeded is false', async () => {
  const fx = makeFixture();
  const newHead = advanceOrigin(fx, 'two\n');
  const event = { payload: { repo: 'test', newHead, changedPaths: ['src/pipeline/x.js', 'docs/readme.md'], restartNeeded: false } };
  const { handleMergeNotice } = loadHandler(fx.live);
  const res = await handleMergeNotice(event, process.env);
  assert.equal(res.action, 'applied');
  assert.deepEqual(res.pluginsToRestart, []);
});

test('restart requested with no core path changed sends no restart notice', async () => {
  const fx = makeFixture();
  const newHead = advanceOrigin(fx, 'two\n');
  const event = { payload: { repo: 'test', newHead, changedPaths: ['src/other.js'], restartNeeded: true } };
  const { handleMergeNotice } = loadHandler(fx.live);
  const logged = [];
  const origInfo = console.info;
  console.info = (msg) => logged.push(String(msg));
  let res;
  try {
    res = await handleMergeNotice(event, process.env);
  } finally {
    console.info = origInfo;
  }
  assert.equal(res.action, 'applied');
  assert.deepEqual(res.pluginsToRestart, []);
  assert.equal(logged.some((m) => m.includes('Notifying plugins to restart')), false);
});
