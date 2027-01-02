'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { verifyDiffInScratch } = require('./diff-scratch-verify');

const GOOD_DIFF = [
  'diff --git a/a.txt b/a.txt',
  '--- a/a.txt',
  '+++ b/a.txt',
  '@@ -1 +1 @@',
  '-one',
  '+two',
  '',
].join('\n');

const BAD_DIFF = [
  'diff --git a/nope.txt b/nope.txt',
  '--- a/nope.txt',
  '+++ b/nope.txt',
  '@@ -1 +1 @@',
  '-x',
  '+y',
  '',
].join('\n');

function fakeRepo() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fake-repo-'));
}

// Materializer that writes a.txt into the scratch dir and remembers which dir it got.
function recordingMaterialize(seen) {
  return (dir) => {
    seen.dir = dir;
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  };
}

function insideOf(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

test('applies the diff in scratch; every runner cwd is the scratch dir, not inside repoRoot', () => {
  const repoRoot = fakeRepo();
  const seen = {};
  const cwds = [];
  const runner = ({ cwd }) => {
    cwds.push(cwd);
    return { status: 0, timedOut: false, stdout: 'ok', stderr: '' };
  };
  const out = verifyDiffInScratch({
    repoRoot,
    diffText: GOOD_DIFF,
    commands: ['cmd1', 'cmd2'],
    runner,
    materialize: recordingMaterialize(seen),
  });
  assert.equal(out.length, 2);
  assert.deepEqual(out.map((o) => o.outcome), ['pass', 'pass']);
  assert.equal(cwds.length, 2);
  for (const cwd of cwds) {
    assert.equal(cwd, seen.dir, 'runner cwd must equal the scratch dir');
    assert.ok(!insideOf(cwd, repoRoot), 'scratch dir must not be inside repoRoot');
  }
  assert.ok(!fs.existsSync(seen.dir), 'scratch dir is removed after the call');
  fs.rmSync(repoRoot, { recursive: true, force: true });
});

test('runner results map to pass (status 0), fail (non-zero), and timed-out (timedOut)', () => {
  const repoRoot = fakeRepo();
  const seen = {};
  const results = [
    { status: 0, timedOut: false, stdout: 'fine', stderr: '' },
    { status: 1, timedOut: false, stdout: '', stderr: 'boom' },
    { status: null, timedOut: true, stdout: 'partial', stderr: '' },
  ];
  let i = 0;
  const out = verifyDiffInScratch({
    repoRoot,
    diffText: GOOD_DIFF,
    commands: ['a', 'b', 'c'],
    runner: () => results[i++],
    materialize: recordingMaterialize(seen),
  });
  assert.deepEqual(out.map((o) => o.outcome), ['pass', 'fail', 'timed-out']);
  assert.ok(out[1].excerpt.includes('boom'));
  fs.rmSync(repoRoot, { recursive: true, force: true });
});

test('a diff that does not apply gives not-applied for every command and never calls the runner', () => {
  const repoRoot = fakeRepo();
  const seen = {};
  let runnerCalls = 0;
  const out = verifyDiffInScratch({
    repoRoot,
    diffText: BAD_DIFF,
    commands: ['x', 'y'],
    runner: () => {
      runnerCalls += 1;
      return { status: 0, timedOut: false, stdout: '', stderr: '' };
    },
    materialize: recordingMaterialize(seen),
  });
  assert.deepEqual(out.map((o) => o.outcome), ['not-applied', 'not-applied']);
  assert.equal(runnerCalls, 0);
  fs.rmSync(repoRoot, { recursive: true, force: true });
});

test('a materialize that throws gives fail with the error excerpt and never calls the runner', () => {
  const repoRoot = fakeRepo();
  let runnerCalls = 0;
  const out = verifyDiffInScratch({
    repoRoot,
    diffText: GOOD_DIFF,
    commands: ['x'],
    runner: () => {
      runnerCalls += 1;
      return { status: 0, timedOut: false, stdout: '', stderr: '' };
    },
    materialize: () => {
      throw new Error('archive broke');
    },
  });
  assert.equal(out[0].outcome, 'fail');
  assert.ok(out[0].excerpt.includes('archive broke'));
  assert.equal(runnerCalls, 0);
  fs.rmSync(repoRoot, { recursive: true, force: true });
});
