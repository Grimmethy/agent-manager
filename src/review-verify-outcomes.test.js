'use strict';

// verifyDiff must answer every ending with the one `result` object (status, reasons, tests, commands, ...), never a bare { outcome } shape
// (cec53eed4 broke that and the stage threw every pass and every covering-test failure away).

const test = require('node:test');
const assert = require('node:assert/strict');
process.env.AGENT_MANAGER_REPO_ROOT = process.env.AGENT_MANAGER_REPO_ROOT || require('node:os').tmpdir();
process.env.AGENT_MANAGER_PIPELINE_DIR = process.env.AGENT_MANAGER_PIPELINE_DIR || require('node:os').tmpdir();
const { verifyDiff } = require('./review-verify.js');
const { makeDeps, longName, TEST_FILE, RAW_DIFF } = require('./review-verify-fixture.js');

// review-verify.js MAX_OUTPUT_CHARS (not exported): the stored-text limit the reason text uses. Kept in step by hand.
const MAX_OUTPUT_CHARS = 4000;

function run(mode, id) {
  const { deps } = makeDeps(mode);
  return verifyDiff({ taskId: `endings-${id}-${process.pid}`, rawDiff: RAW_DIFF, repoRoot: '/nonexistent-repo', mainBranch: 'main', deps });
}

test('covering tests pass: status passed, the file is listed, extra fields kept', () => {
  const r = run('pass', 'pass');
  assert.equal(r.status, 'passed');
  assert.deepEqual(r.tests.ran, [TEST_FILE]);
  assert.equal(r.tests.passed, true);
  assert.equal(r.outcome, 'pass');
  assert.equal(r.failingOutput, null);
  assert.equal(r.evidence, null);
  assert.ok(Array.isArray(r.commands));
});

test('covering tests fail with the diff and pass on the base: status failed, verification-failure', () => {
  const r = run('fail-with-diff', 'fail');
  assert.equal(r.status, 'failed');
  assert.equal(r.classification, 'verification-failure');
  assert.deepEqual(r.tests.ran, [TEST_FILE]);
  assert.ok(r.reasons.length >= 1);
  assert.equal(r.outcome, 'tests-failed');
  assert.match(r.failingOutput, /covering js tests failed/);
  assert.equal(r.evidence, null);
});

test('a dep that throws: status inconclusive with the message', () => {
  const r = run('throw', 'throw');
  assert.equal(r.status, 'inconclusive');
  assert.ok(r.reasons.some((x) => /verification errored/.test(x) && /boom/.test(x)));
  assert.equal(r.outcome, 'tool-error');
  assert.match(r.evidence, /boom/);
  assert.equal(r.failingOutput, null);
});

test('(1) a test that fails once with the diff and passes on the second run: inconclusive with the reason', () => {
  const r = run('fail-once', 'once');
  assert.equal(r.status, 'inconclusive');
  assert.ok(r.reasons.includes('failed once, passed on a second run'), `reasons: ${JSON.stringify(r.reasons)}`);
  assert.notEqual(r.status, 'failed');
});

test('(2) a test that fails on both runs with the diff: failed', () => {
  const r = run('fail-with-diff', 'twice');
  assert.equal(r.status, 'failed');
  assert.ok(!r.reasons.includes('failed once, passed on a second run'));
});

test('(3) an error in the middle of the test step: inconclusive and tests null', () => {
  const r = run('throw-mid-test', 'mid');
  assert.equal(r.status, 'inconclusive');
  assert.equal(r.tests, null);
  assert.equal(r.outcome, 'tool-error');
  assert.match(r.evidence, /test runner died mid-step/);
});

test('a long name of a failing test: the record holds the cut name, the regression is still recognised', () => {
  const r = run('fail-long-name', 'long');
  assert.equal(r.status, 'failed');
  assert.equal(r.tests.failures.length, 1);
  const stored = r.tests.failures[0];
  // the kept part is cut to the limit; the marker says how much was dropped, as for the reason text
  assert.equal(stored.indexOf('\n[Gate output truncated'), MAX_OUTPUT_CHARS);
  assert.ok(stored.slice(0, stored.indexOf('\n[Gate output truncated')).length <= MAX_OUTPUT_CHARS);
  assert.ok(stored.startsWith(longName('A').slice(0, MAX_OUTPUT_CHARS)));
  assert.ok(stored.length < longName('A').length);
});

test('two long names that differ only at the end are not taken for one: the regression is still recognised', () => {
  const r = run('fail-long-name-b', 'longb');
  assert.equal(r.status, 'failed');
  assert.ok(!r.tests.preexisting || r.tests.preexisting.length === 0);
  assert.equal(r.tests.failures.length, 1);
  assert.ok(r.tests.failures[0].startsWith(longName('B').slice(0, MAX_OUTPUT_CHARS)));
});

function runFull(mode, id) {
  const { deps, calls, cleanups } = makeDeps(mode);
  const r = verifyDiff({ taskId: `endings-${id}-${process.pid}`, rawDiff: RAW_DIFF, repoRoot: '/nonexistent-repo', mainBranch: 'main', deps });
  return { r, calls, cleanups };
}

test('the base re-run: a covering test that fails with the diff is run again with the diff reverted', () => {
  const { r, calls } = runFull('fail-with-diff', 'basererun');
  assert.equal(r.status, 'failed');
  assert.ok(calls.some((c) => c.bin === 'node' && c.args[0] !== '--check' && c.applied === true), 'no run with the diff applied');
  assert.ok(calls.some((c) => c.bin === 'node' && c.args[0] !== '--check' && c.applied === false), 'no run on the base with the diff reverted');
});

test('the scratch worktree is cleaned up once when it was prepared', () => {
  const { cleanups } = runFull('pass', 'cleanup');
  assert.equal(cleanups.length, 1);
});

test('an errored run is inconclusive and never classed as a verification failure', () => {
  const { r } = runFull('throw', 'errclass');
  assert.equal(r.status, 'inconclusive');
  assert.notEqual(r.classification, 'verification-failure');
});
