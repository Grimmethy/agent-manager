'use strict';

// Tests the caller-less gate wired into inertAdditionsCheck (review-advisory-checks.js). Run: node --test src/review-inert-addition-path.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { inertAdditionsCheck } = require('./review-advisory-checks.js');

const REPO_ROOT = path.resolve(__dirname, '..');
const MODULE = 'server/core/license_overrides.py';
const TEST_FILE = 'tests/test_license_overrides.py';

function newFile(file, lines) {
  return ['diff --git a/' + file + ' b/' + file, 'new file mode 100644', '--- /dev/null', '+++ b/' + file, '@@ -0,0 +1,' + lines.length + ' @@', ...lines.map((l) => '+' + l)].join('\n') + '\n';
}

const rawDiff = newFile(MODULE, ['def apply_override(x):', '    return x']) + newFile(TEST_FILE, ['def test_apply():', '    assert True']);

function makeTask() {
  return {
    id: 'adhoc-license-overrides-path-test',
    source: 'adhoc',
    adhocResolution: 'implemented',
    rawDiff,
    history: [],
    promptContext: { rawText: 'add a license override helper' },
  };
}

const noFindings = () => ({ inert: [], considered: 0, unknown: 0 });
const noopOutcome = () => {};

function runCheck(findCallers) {
  return inertAdditionsCheck({
    task: makeTask(),
    repoRoot: REPO_ROOT,
    factCheckVerdict: null,
    recordModelOutcome: noopOutcome,
    findInertFn: noFindings,
    findCallers,
  });
}

function withEnv(name, value, fn) {
  const saved = process.env[name];
  if (value === undefined) delete process.env[name]; else process.env[name] = value;
  try { return fn(); } finally {
    if (saved === undefined) delete process.env[name]; else process.env[name] = saved;
  }
}

test('protected: a production importer of the new module is not blocked', () => {
  const result = withEnv('AGENT_MANAGER_REVIEW_INERT_BLOCK', undefined, () =>
    runCheck(() => ['src/existing-consumer.js']));
  assert.ok(!(result && result.verdict === 'blocked' && result.blockedStage === 'review'), 'expected no review block');
});

test('non-hub adhoc build adding a module with no caller is blocked at review', () => {
  const result = withEnv('AGENT_MANAGER_REVIEW_INERT_BLOCK', undefined, () => runCheck(() => []));
  assert.ok(result, 'expected a block result');
  assert.equal(result.verdict, 'blocked');
  assert.equal(result.blockedStage, 'review');
  assert.ok(result.blockedReason.includes(MODULE), 'reason names the module path');
  assert.ok(result.blockedReason.includes('no caller'), 'reason says no caller');
});

test('the block holds when AGENT_MANAGER_REVIEW_INERT_BLOCK is set to shadow', () => {
  const result = withEnv('AGENT_MANAGER_REVIEW_INERT_BLOCK', 'shadow', () => runCheck(() => []));
  assert.ok(result, 'expected a block result');
  assert.equal(result.verdict, 'blocked');
  assert.equal(result.blockedStage, 'review');
  assert.ok(result.blockedReason.includes(MODULE));
});
