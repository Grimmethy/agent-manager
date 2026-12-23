'use strict';

// The consumer must keep the status that verifyDiff returns, for each ending, instead of dropping the result.

const test = require('node:test');
const assert = require('node:assert/strict');
process.env.AGENT_MANAGER_REPO_ROOT = process.env.AGENT_MANAGER_REPO_ROOT || require('node:os').tmpdir();
process.env.AGENT_MANAGER_PIPELINE_DIR = process.env.AGENT_MANAGER_PIPELINE_DIR || require('node:os').tmpdir();
const { verifyDiff } = require('./review-verify.js');
const { summariseExecutedVerification } = require('./review-executed-verification.js');
const { makeDeps, RAW_DIFF } = require('./review-verify-fixture.js');

function verifyWith(mode, id) {
  const { deps } = makeDeps(mode);
  return verifyDiff({ taskId: `real-verify-${id}-${process.pid}`, rawDiff: RAW_DIFF, repoRoot: '/nonexistent-repo', mainBranch: 'main', deps });
}

test('a passing verification keeps status passed through the consumer', () => {
  const ev = verifyWith('pass', 'pass');
  const s = summariseExecutedVerification(ev);
  assert.equal(s.status, 'passed');
});

test('a failure that fails on both runs keeps status failed through the consumer', () => {
  const ev = verifyWith('fail-with-diff', 'fail');
  const s = summariseExecutedVerification(ev);
  assert.equal(s.status, 'failed');
});

test('a failure that passes on the second run keeps status inconclusive through the consumer', () => {
  const ev = verifyWith('fail-once', 'once');
  const s = summariseExecutedVerification(ev);
  assert.equal(s.status, 'inconclusive');
});
