'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');
const { promisify } = require('node:util');
const { fastForwardSkills } = require('../src/skills-checkout.js');

const execP = promisify(execFile);
const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const configure = (dir) => {
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['config', 'user.email', 'test@example.invalid']);
};
// Spy exec: records the args of every git call, then runs the real git.
const spyExec = (calls) => (file, args, opts) => {
  calls.push(args);
  return execP(file, args, opts);
};

function commitFile(dir, name, text, msg) {
  fs.writeFileSync(path.join(dir, name), text);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', msg]);
  return git(dir, ['rev-parse', 'HEAD']);
}

// Temp-only fixture: a bare origin, a clone used as the checkout, and a second clone that pushes to origin.
function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-ff-'));
  const origin = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  const checkout = path.join(root, 'checkout');
  const other = path.join(root, 'other');
  git(root, ['-c', 'init.defaultBranch=main', 'init', '--bare', '-q', origin]);
  git(root, ['-c', 'init.defaultBranch=main', 'init', '-q', seed]);
  configure(seed);
  commitFile(seed, 'a.txt', 'one\n', 'one');
  git(seed, ['push', '-q', origin, 'main']);
  git(root, ['clone', '-q', origin, checkout]);
  configure(checkout);
  git(root, ['clone', '-q', origin, other]);
  configure(other);
  return { root, origin, checkout, other };
}

async function withFixture(fn) {
  const fx = makeFixture();
  try {
    await fn(fx);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
}

function pushNewCommit(fx) {
  const sha = commitFile(fx.other, 'b.txt', 'two\n', 'two');
  git(fx.other, ['push', '-q', 'origin', 'main']);
  return sha;
}

test('(a) a sha the checkout lacks fast-forwards HEAD to that sha', async () => {
  await withFixture(async (fx) => {
    const newSha = pushNewCommit(fx);
    assert.notEqual(git(fx.checkout, ['rev-parse', 'HEAD']), newSha);
    const logs = [];
    const res = await fastForwardSkills({ dir: fx.checkout, sha: newSha, exec: execP, log: (l) => logs.push(l) });
    assert.deepEqual(res, { pulled: true });
    assert.equal(git(fx.checkout, ['rev-parse', 'HEAD']), newSha);
    assert.equal(logs.length, 0);
  });
});

test('(b) the same sha again runs no pull and leaves HEAD unchanged', async () => {
  await withFixture(async (fx) => {
    const newSha = pushNewCommit(fx);
    await fastForwardSkills({ dir: fx.checkout, sha: newSha, exec: execP, log: () => {} });
    const calls = [];
    const logs = [];
    const res = await fastForwardSkills({ dir: fx.checkout, sha: newSha, exec: spyExec(calls), log: (l) => logs.push(l) });
    assert.deepEqual(res, { skipped: 'current' });
    assert.equal(calls.some((args) => args.includes('pull')), false);
    assert.equal(git(fx.checkout, ['rev-parse', 'HEAD']), newSha);
    assert.equal(logs.length, 0);
  });
});

test('(c) a diverged checkout is left unchanged, resolves, and logs exactly one line', async () => {
  await withFixture(async (fx) => {
    const newSha = pushNewCommit(fx);
    const localSha = commitFile(fx.checkout, 'local.txt', 'local\n', 'local only');
    const logs = [];
    const res = await fastForwardSkills({ dir: fx.checkout, sha: newSha, exec: execP, log: (l) => logs.push(l) });
    assert.deepEqual(res, { pulled: false });
    assert.equal(git(fx.checkout, ['rev-parse', 'HEAD']), localSha);
    assert.equal(fs.existsSync(path.join(fx.checkout, 'local.txt')), true);
    assert.equal(logs.length, 1);
    assert.ok(logs[0].includes(newSha));
    assert.ok(!logs[0].includes(fx.root));
  });
});

test('(d) dir unset runs no git', async () => {
  const calls = [];
  const logs = [];
  const res = await fastForwardSkills({ dir: undefined, sha: 'abc', exec: spyExec(calls), log: (l) => logs.push(l) });
  assert.deepEqual(res, { skipped: 'unset' });
  assert.equal(calls.length, 0);
  assert.equal(logs.length, 0);
});
