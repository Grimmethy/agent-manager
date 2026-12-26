'use strict';

// Whole-suite gate for run_bash: a builder's whole-suite command is refused before any sandbox runs, and the answer names the covering test
// files. The tests inject the sandboxWrap seam (the one place runBashTool reaches the sandbox and then execs), which records calls and reports
// the sandbox as unavailable, so no real suite can start.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const scoped = require('./scoped-test-runner.js');
const { runBashTool } = require('./local-tool-fs-tools.js');

const WHOLE_SUITE = [
  'npm test',
  'npm run test',
  'node --test',
  'node --test --test-reporter=spec',
  'python3 -m unittest discover',
  'cd x && npm test',
  '$(npm test)',
  'npm test | tail -5',
];

const NAMED = [
  'node --test src/x.test.js',
  'npm test -- src/x.test.js',
  'python3 -m unittest src/test_x.py',
  'python3 -m unittest discover -s src -p test_x.py',
];

// The injected sandbox seam records every call; returning available:false makes runBashTool stop right after it, so nothing runs.
function runCommand(command, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whole-suite-'));
  const calls = [];
  const sandboxWrap = (bin, argv) => { calls.push({ bin, argv }); return { available: false }; };
  const result = runBashTool([dir], { command, sandboxWrap, changedFiles: [], ...extra });
  return { result, calls };
}

const REFUSED = /not run from run_bash/;

for (const cmd of WHOLE_SUITE) {
  test(`isWholeSuiteCommand flags "${cmd}"`, () => {
    assert.equal(scoped.isWholeSuiteCommand(cmd), true);
  });
  test(`run_bash refuses "${cmd}" without reaching the sandbox`, () => {
    const { result, calls } = runCommand(cmd);
    assert.match(result.error, REFUSED);
    assert.equal(calls.length, 0);
  });
}

for (const cmd of NAMED) {
  test(`named test run "${cmd}" is not flagged and reaches the sandbox`, () => {
    assert.equal(scoped.isWholeSuiteCommand(cmd), false);
    const { result, calls } = runCommand(cmd);
    assert.equal(calls.length, 1);
    assert.doesNotMatch(String(result.error || ''), REFUSED);
  });
}

test('exemption: a task that asks for the whole suite runs npm test through the sandbox', () => {
  const { result, calls } = runCommand('npm test', { allowWholeSuite: true });
  assert.equal(calls.length, 1);
  assert.doesNotMatch(String(result.error || ''), REFUSED);
});

test('read-only chat is never refused by the whole-suite gate', () => {
  const { calls } = runCommand('npm test', { readOnly: true });
  assert.equal(calls.length, 1);
});

test('the refusal names the real covering test file for a changed source file', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'whole-suite-repo-'));
  fs.mkdirSync(path.join(repo, 'src'));
  fs.writeFileSync(path.join(repo, 'src', 'x.js'), 'module.exports = {};\n');
  fs.writeFileSync(path.join(repo, 'src', 'x.test.js'), "require('./x.js');\n");
  const answer = scoped.wholeSuiteAnswer(repo, ['src/x.js'], 'npm test');
  assert.match(answer, /src\/x\.test\.js/);
  assert.match(answer, /not run from run_bash/);
});

test('with no changed files the refusal tells the builder to name the file explicitly', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'whole-suite-empty-'));
  const answer = scoped.wholeSuiteAnswer(repo, [], 'npm test');
  assert.match(answer, /name the test file explicitly/);
});

// Task-level: the task's own words decide allowWholeSuite, and that value reaches runBashTool.
test('a task that asks for the whole suite runs it through runBashTool', () => {
  const task = { promptContext: { rawText: 'Fix the parser. Run the whole test suite before you finish.' } };
  assert.equal(scoped.taskAsksWholeSuite(task), true);
  const { result, calls } = runCommand('npm test', { allowWholeSuite: scoped.taskAsksWholeSuite(task) });
  assert.equal(calls.length, 1);
  assert.doesNotMatch(String(result.error || ''), REFUSED);
});

test('a task that does not ask gets the answer and the sandbox is never reached', () => {
  const task = { promptContext: { rawText: 'Fix the parser.', acceptanceCriteria: ['node --test src/parser.test.js passes'] } };
  assert.equal(scoped.taskAsksWholeSuite(task), false);
  const { result, calls } = runCommand('npm test', { allowWholeSuite: scoped.taskAsksWholeSuite(task) });
  assert.match(result.error, REFUSED);
  assert.equal(calls.length, 0);
});

test('a task that forbids the whole suite is not treated as asking for it', () => {
  const task = { promptContext: { rawText: 'Fix the parser. Never the whole suite.' } };
  assert.equal(scoped.taskAsksWholeSuite(task), false);
});

test('a named test file in the task text is not a whole-suite request', () => {
  const task = { promptContext: { acceptanceCriteria: ['npm test -- src/parser.test.js exits 0'] } };
  assert.equal(scoped.taskAsksWholeSuite(task), false);
});

// Wrapped, redirected and parenthesized whole-suite forms must still be flagged.
const WRAPPED_WHOLE = [
  'timeout 600 npm test',
  'nice -n 5 npm test',
  'FOO=1 npm test',
  '(npm test)',
  'bash -c "npm test"',
  'nohup npm test',
  'env -i FOO=1 npm test',
  'npm test 2>&1',
  'npm test &> out',
  'npm test >& out',
  'python3 -m unittest discover -s tests',
];
for (const cmd of WRAPPED_WHOLE) {
  test(`isWholeSuiteCommand flags wrapped or redirected "${cmd}"`, () => {
    assert.equal(scoped.isWholeSuiteCommand(cmd), true);
  });
}

// Quote-blind text, named test files (quoted or wrapped) and discover with a single named -p file are not whole-suite.
const NOT_WHOLE = [
  'echo "npm test && x"',
  'python3 -m unittest discover -s tests -p "test_x.py"',
  'node --test "src/x.test.js"',
  'python3 -m unittest "tests/test_x.py"',
  'bash -c "npm test -- src/x.test.js"',
  'timeout 600 node --test src/x.test.js',
];
for (const cmd of NOT_WHOLE) {
  test(`isWholeSuiteCommand does not flag "${cmd}"`, () => {
    assert.equal(scoped.isWholeSuiteCommand(cmd), false);
  });
}
