'use strict';

// verifyDiff must answer every ending with the one `result` object (status, reasons, tests, commands, ...), never a bare { outcome } shape
// (cec53eed4 broke that and the stage threw every pass and every covering-test failure away).

const test = require('node:test');
const assert = require('node:assert/strict');
process.env.AGENT_MANAGER_REPO_ROOT = process.env.AGENT_MANAGER_REPO_ROOT || require('node:os').tmpdir();
process.env.AGENT_MANAGER_PIPELINE_DIR = process.env.AGENT_MANAGER_PIPELINE_DIR || require('node:os').tmpdir();
const { verifyDiff } = require('./review-verify.js');
const { makeDeps, TEST_FILE, RAW_DIFF } = require('./review-verify-fixture.js');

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
