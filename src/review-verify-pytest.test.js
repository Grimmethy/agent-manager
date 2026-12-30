'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { verifyDiff } = require('./review-verify.js');

const DIFF = ['diff --git a/tests/test_x.py b/tests/test_x.py', 'new file mode 100644', '--- /dev/null', '+++ b/tests/test_x.py', '@@ -0,0 +1,2 @@', '+def test_a():', '+    assert 1 == 1', ''].join('\n');

const PYTEST_FILE = 'def test_a():\n    assert 1 == 1\n';
const TESTCASE_FILE = 'import unittest\n\nclass T(unittest.TestCase):\n    def test_a(self):\n        self.assertEqual(1, 1)\n';

const ok = (out = '') => ({ ran: true, timedOut: false, exitCode: 0, fullOutput: out, output: out, missingModules: [] });
const bad = (out, code = 1) => ({ ran: true, timedOut: false, exitCode: code, fullOutput: out, output: out, missingModules: [] });

// Runs verifyDiff in a temp worktree holding tests/test_x.py. The stubbed run answers pytest/unittest by `pytest(reversed)`, where `reversed` is true
// while the diff is un-applied (the base run), so a failure that exists only with the diff is attributable to the diff.
function verify({ fileText, pytest, sandboxDown = false, unapplyOk = true }) {
  const calls = [];
  let reversed = false;
  let wt = null;
  const deps = {
    resolvePy: () => 'python3',
    prepare: (repoRoot, mainBranch, worktreeDir) => {
      wt = worktreeDir;
      fs.mkdirSync(path.join(worktreeDir, 'tests'), { recursive: true });
      fs.writeFileSync(path.join(worktreeDir, 'tests', 'test_x.py'), fileText);
      return { ok: true };
    },
    relink: () => {},
    applyDiff: () => { reversed = false; return { applied: true }; },
    unapplyDiff: () => { reversed = true; return { applied: unapplyOk }; },
    findTests: () => ({ js: [], py: ['tests/test_x.py'] }),
    pyProbe: () => ({ ok: true }),
    precheck: { check: () => ({ ok: true }) },
    run: ({ bin, args }) => {
      calls.push({ bin, args });
      if (sandboxDown) return { ran: false, reason: 'bwrap sandbox unavailable' };
      if (args[1] === 'py_compile') return ok();
      if (args[1] === 'pytest') return pytest(reversed);
      return ok();
    },
  };
  let result;
  try {
    result = verifyDiff({ taskId: 'review-verify-pytest-test', rawDiff: DIFF, repoRoot: path.join(__dirname, '..'), mainBranch: 'main', pythonBin: 'python3', deps });
  } finally {
    if (wt) fs.rmSync(wt, { recursive: true, force: true });
  }
  return { result, calls };
}

test('pytest-style file whose tests pass is run under pytest and reported as passed', () => {
  const { result, calls } = verify({ fileText: PYTEST_FILE, pytest: () => ok('1 passed') });
  const run = calls.find((c) => c.args[1] === 'pytest');
  assert.ok(run, 'pytest was run');
  assert.deepEqual(run.args, ['-m', 'pytest', '-q', '-rfE', 'tests/test_x.py']);
  assert.equal(result.tests.passed, true);
});

test('pytest-style file with a failing test is blocked and the blocked result names it', () => {
  const { result } = verify({ fileText: PYTEST_FILE, pytest: (reversed) => (reversed ? ok('1 passed') : bad('FAILED tests/test_x.py::test_a - AssertionError\n1 failed')) });
  assert.notEqual(result.status, 'passed');
  assert.notEqual(result.tests.passed, true);
  assert.match(JSON.stringify(result), /test_a/);
});

test('pytest missing for the python is blocked with the reason stated', () => {
  const { result } = verify({ fileText: PYTEST_FILE, pytest: () => bad('/usr/bin/python3: No module named pytest', 1) });
  assert.notEqual(result.status, 'passed');
  assert.notEqual(result.tests.passed, true);
  assert.match(JSON.stringify(result), /pytest is not installed for this python/);
});

test('pytest exiting with an error and naming no test is blocked, never passed', () => {
  const { result } = verify({ fileText: PYTEST_FILE, pytest: () => bad('ERROR: usage: pytest\nerror: unrecognized arguments', 4) });
  assert.notEqual(result.status, 'passed');
  assert.notEqual(result.tests.passed, true);
});

test('a unittest TestCase file keeps the unittest args', () => {
  const { calls } = verify({ fileText: TESTCASE_FILE, pytest: () => ok('1 passed') });
  const run = calls.find((c) => c.args[1] === 'unittest');
  assert.ok(run, 'unittest was run');
  assert.deepEqual(run.args, ['-m', 'unittest', 'tests.test_x']);
  assert.ok(!calls.some((c) => c.args[1] === 'pytest'), 'pytest was not used');
});

test('a file that does not load with the diff but passes on the base is failed, not blamed on the base', () => {
  const out = '==== short test summary info ====\nERROR tests/test_x.py - ImportError: cannot import name\n1 error in 0.05s';
  const { result } = verify({ fileText: PYTEST_FILE, pytest: (reversed) => (reversed ? ok('1 passed') : bad(out, 2)) });
  assert.equal(result.status, 'failed');
  assert.match(JSON.stringify(result), /tests\/test_x\.py/);
});

test('a failed subtest is failed and named', () => {
  const out = 'SUBFAILED(i=2) tests/test_x.py::test_a - assert 2 == 3\n1 failed, 1 passed';
  const { result } = verify({ fileText: PYTEST_FILE, pytest: (reversed) => (reversed ? ok('1 passed') : bad(out)) });
  assert.equal(result.status, 'failed');
  assert.match(JSON.stringify(result), /test_a/);
});

test('a TestCase file that also imports pytest runs under unittest, so a python without pytest does not stop it', () => {
  const fileText = `try:\n    import pytest\nexcept ImportError:\n    pytest = None\n${TESTCASE_FILE}`;
  const { result, calls } = verify({ fileText, pytest: () => bad('No module named pytest') });
  assert.ok(!calls.some((c) => c.args[1] === 'pytest'), 'pytest was not used');
  assert.equal(result.tests.passed, true);
});

test('pytest exiting 5 with a no-tests summary is reported as not run, never passed', () => {
  const { result } = verify({ fileText: PYTEST_FILE, pytest: () => bad('collected 0 items\n\nno tests ran in 0.01s', 5) });
  assert.notEqual(result.status, 'passed');
  assert.notEqual(result.tests.passed, true);
  assert.match(JSON.stringify(result.tests.couldNotRun || []), /no tests ran/);
});

test('exit 5 beside a listed failure is a failure, not a run with no tests', () => {
  const out = 'FAILED tests/test_x.py::test_a - AssertionError\nno tests ran in 0.01s';
  const { result } = verify({ fileText: PYTEST_FILE, pytest: (reversed) => (reversed ? ok('1 passed') : bad(out, 5)) });
  assert.equal(result.status, 'failed');
  assert.match(JSON.stringify(result), /test_a/);
});

test('an unavailable bwrap sandbox leaves nothing executed, reported as inconclusive', () => {
  const { result } = verify({ fileText: PYTEST_FILE, pytest: () => ok('1 passed'), sandboxDown: true });
  assert.equal(result.status, 'inconclusive');
  assert.match(JSON.stringify(result), /the bwrap sandbox is unavailable, so nothing was executed/);
});

test('a failure that cannot be checked against the base is inconclusive, never blamed on the diff', () => {
  const { result } = verify({ fileText: PYTEST_FILE, pytest: () => bad('FAILED tests/test_x.py::test_a - AssertionError\n1 failed'), unapplyOk: false });
  assert.equal(result.status, 'inconclusive');
  assert.match(JSON.stringify(result), /could not be reversed/);
});
