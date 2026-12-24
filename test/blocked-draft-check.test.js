'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { checkBlockedDraft } = require('../src/blocked-draft-check.js');

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

const PKG = '{"name":"fixture","private":true}\n';
const MATH_BASE = 'module.exports = { double: (x) => x * 2 };\n';
const MATH_TEST = "const { test } = require('node:test');\nconst assert = require('node:assert/strict');\nconst { double } = require('./math.js');\ntest('double', () => { assert.equal(double(2), 4); });\n";
const OTHER_TEST = "const { test } = require('node:test');\nconst assert = require('node:assert/strict');\nconst { double } = require('./math.js');\ntest('other', () => { assert.equal(double(3), 6); });\n";

// A temp git repo with a bare origin, so prepareAdhocWorktree can fetch origin/main.
function makeFixture(files) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bdc-test-'));
  const origin = path.join(base, 'origin.git');
  const repo = path.join(base, 'repo');
  git(base, ['init', '-q', '--bare', '-b', 'main', origin]);
  git(base, ['init', '-q', '-b', 'main', repo]);
  git(repo, ['config', 'user.email', 't@example.com']);
  git(repo, ['config', 'user.name', 'test']);
  const all = { 'package.json': PKG, ...files };
  for (const [rel, content] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), content);
  }
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'base']);
  git(repo, ['remote', 'add', 'origin', origin]);
  git(repo, ['push', '-q', 'origin', 'main']);
  return { base, repo };
}

// Builds a diff by editing a clone of the base: { relPath: newContent }.
function makeDiff(fixture, edits) {
  const clone = path.join(fixture.base, `clone-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  git(fixture.base, ['clone', '-q', path.join(fixture.base, 'origin.git'), clone]);
  for (const [rel, content] of Object.entries(edits)) fs.writeFileSync(path.join(clone, rel), content);
  git(clone, ['add', '-A']);
  return git(clone, ['diff', '--cached', '--full-index']);
}

// Test-only runner: plain node --test, because bwrap is not available here. Production uses the sandboxed default.
const plainTestRunner = (cwd, file, timeoutMs) => {
  // Strip NODE_TEST_CONTEXT: when this test file runs under node --test, a nested run would otherwise report nothing and exit 0.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ['--test', file], { cwd, env, encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error || r.signal || typeof r.status !== 'number') return { finished: false };
  return { finished: true, passed: r.status === 0 };
};

function runCheck(fixture, opts) {
  const id = path.basename(fixture.base).replace(/[^\w]/g, '');
  return checkBlockedDraft({
    repoRoot: fixture.repo,
    mainBranch: 'main',
    worktreeDir: path.join(fixture.base, 'wt'),
    branchName: `throwaway/bdc-${id}`,
    runTest: plainTestRunner,
    ...opts,
  });
}

function withFixture(files, fn) {
  const fixture = makeFixture(files);
  try { return fn(fixture); } finally { fs.rmSync(fixture.base, { recursive: true, force: true }); }
}

test('a draft whose own test passes but breaks a second test file lists it in newFailures', () => {
  withFixture({ 'src/math.js': MATH_BASE, 'src/math.test.js': MATH_TEST, 'src/other.test.js': OTHER_TEST }, (fixture) => {
    const diff = makeDiff(fixture, {
      'src/math.js': 'module.exports = { double: (x) => x * 2 + 1 };\n',
      'src/math.test.js': MATH_TEST.replace('assert.equal(double(2), 4)', 'assert.equal(double(2), 5)'),
    });
    const out = runCheck(fixture, { draftDiff: diff });
    assert.equal(out.applies, true);
    assert.ok(out.newFailures.includes('src/other.test.js'), JSON.stringify(out));
    assert.equal(out.alsoFailOnBase.length, 0);
  });
});

test('a test that also fails on base is in alsoFailOnBase only', () => {
  const broken = "const { test } = require('node:test');\nconst assert = require('node:assert/strict');\nrequire('./math.js');\ntest('broken', () => { assert.equal(1, 2); });\n";
  withFixture({ 'src/math.js': MATH_BASE, 'src/math.test.js': MATH_TEST, 'src/broken.test.js': broken }, (fixture) => {
    const diff = makeDiff(fixture, { 'src/math.js': '// draft note\n' + MATH_BASE });
    const out = runCheck(fixture, { draftDiff: diff });
    assert.equal(out.applies, true);
    assert.ok(out.alsoFailOnBase.includes('src/broken.test.js'), JSON.stringify(out));
    assert.ok(!out.newFailures.includes('src/broken.test.js'));
  });
});

test('a diff that does not apply gives applies false', () => {
  withFixture({ 'src/math.js': MATH_BASE, 'src/math.test.js': MATH_TEST }, (fixture) => {
    const diff = 'diff --git a/src/math.js b/src/math.js\n--- a/src/math.js\n+++ b/src/math.js\n@@ -1,1 +1,1 @@\n-nonexistent line\n+replacement\n';
    const out = runCheck(fixture, { draftDiff: diff });
    assert.equal(out.applies, false);
    assert.deepEqual(out.newFailures, []);
    assert.deepEqual(out.ran, []);
  });
});

test('a run that does not finish is in unfinished, never counted as passed', () => {
  const hang = "require('./math.js');\nwhile (true) {}\n";
  withFixture({ 'src/math.js': MATH_BASE, 'src/math.test.js': MATH_TEST, 'src/hang.test.js': hang }, (fixture) => {
    const diff = makeDiff(fixture, { 'src/math.js': '// draft note\n' + MATH_BASE });
    const out = runCheck(fixture, { draftDiff: diff, timeoutMs: 1500 });
    assert.ok(out.unfinished.includes('src/hang.test.js'), JSON.stringify(out));
    assert.ok(!out.ran.includes('src/hang.test.js'));
  });
});

test('after a thrown error the scratch worktree directory is gone', () => {
  withFixture({ 'src/math.js': MATH_BASE, 'src/math.test.js': MATH_TEST }, (fixture) => {
    const diff = makeDiff(fixture, { 'src/math.js': '// draft note\n' + MATH_BASE });
    const worktreeDir = path.join(fixture.base, 'wt');
    assert.throws(() => runCheck(fixture, { draftDiff: diff, runTest: () => { throw new Error('boom'); } }), /boom/);
    assert.equal(fs.existsSync(worktreeDir), false);
  });
});
