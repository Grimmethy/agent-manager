'use strict';

// Tests the caller-less gate wired into inertAdditionsCheck (review-advisory-checks.js). Run: node --test src/review-inert-addition-path.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { inertAdditionsCheck, inertExemptionPhrase } = require('./review-advisory-checks.js');

const REPO_ROOT = path.resolve(__dirname, '..');
const MODULE = 'server/core/license_overrides.py';
const TEST_FILE = 'tests/test_license_overrides.py';

function newFile(file, lines) {
  return ['diff --git a/' + file + ' b/' + file, 'new file mode 100644', '--- /dev/null', '+++ b/' + file, '@@ -0,0 +1,' + lines.length + ' @@', ...lines.map((l) => '+' + l)].join('\n') + '\n';
}

const rawDiff = newFile(MODULE, ['def apply_override(x):', '    return x']) + newFile(TEST_FILE, ['def test_apply():', '    assert True']);

function makeTask(overrides = {}) {
  return Object.assign({
    id: 'adhoc-license-overrides-path-test',
    source: 'adhoc',
    adhocResolution: 'implemented',
    rawDiff,
    history: [],
    promptContext: { rawText: 'add a license override helper' },
  }, overrides);
}

const noFindings = () => ({ inert: [], considered: 0, unknown: 0 });
const noopOutcome = () => {};

function runCheck(findCallers, task = makeTask()) {
  return inertAdditionsCheck({
    task,
    repoRoot: REPO_ROOT,
    factCheckVerdict: null,
    recordModelOutcome: noopOutcome,
    findInertFn: noFindings,
    findCallers,
  });
}

function runCheckWithInert(findInertFn, findCallers, task) {
  return inertAdditionsCheck({
    task,
    repoRoot: REPO_ROOT,
    factCheckVerdict: null,
    recordModelOutcome: noopOutcome,
    findInertFn,
    findCallers,
  });
}

const oneInertAddition = () => ({ inert: [{ file: MODULE, line: 1, name: 'apply_override' }], considered: 1, unknown: 0 });

function withEnv(name, value, fn) {
  const saved = process.env[name];
  if (value === undefined) delete process.env[name]; else process.env[name] = value;
  try { return fn(); } finally {
    if (saved === undefined) delete process.env[name]; else process.env[name] = saved;
  }
}

function isReviewBlock(result) {
  return !!(result && result.verdict === 'blocked' && result.blockedStage === 'review');
}

test('protected: a production importer of the new module is not blocked', () => {
  const result = withEnv('AGENT_MANAGER_REVIEW_INERT_BLOCK', undefined, () =>
    runCheck(() => ['src/existing-consumer.js']));
  assert.ok(!isReviewBlock(result), 'expected no review block');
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

test('(1) task text saying "no caller yet" passes the caller-less check and writes an advisory event naming the file', () => {
  const task = makeTask({ promptContext: { rawText: 'Feature Forge step 4: add the batch module, no caller yet' } });
  const result = withEnv('AGENT_MANAGER_REVIEW_INERT_BLOCK', undefined, () => runCheck(() => [], task));
  assert.ok(!isReviewBlock(result), 'expected no review block');
  const advisory = task.history.filter((e) => e && e.stage === 'advisory' && JSON.stringify(e).includes(MODULE));
  assert.ok(advisory.length >= 1, 'expected an advisory history event naming ' + MODULE);
  assert.ok(JSON.stringify(advisory).includes('no caller yet'), 'event names the matched phrase');
});

test('(2) the same diff with task text lacking the three phrases is blocked', () => {
  const result = withEnv('AGENT_MANAGER_REVIEW_INERT_BLOCK', undefined, () => runCheck(() => []));
  assert.ok(isReviewBlock(result), 'expected a review block');
  assert.ok(result.blockedReason.includes(MODULE));
});

test('(3) the phrases only in the draft own response do not exempt the diff', () => {
  const task = makeTask({
    promptContext: { rawText: 'add a license override helper' },
    implementResponse: 'This is foundation only; no caller yet; inert until wired.',
  });
  const result = withEnv('AGENT_MANAGER_REVIEW_INERT_BLOCK', undefined, () => runCheck(() => [], task));
  assert.ok(isReviewBlock(result), 'expected a review block');
});

test('(5) a task with no rawText is blocked as today', () => {
  const task = makeTask({ promptContext: undefined });
  const result = withEnv('AGENT_MANAGER_REVIEW_INERT_BLOCK', undefined, () => runCheck(() => [], task));
  assert.ok(isReviewBlock(result), 'expected a review block');
});

test('"inert until" in rawText exempts the caller-less check through the shared helper', () => {
  const task = makeTask({ promptContext: { rawText: 'stage 2 helper, inert until the merge step lands' } });
  const result = withEnv('AGENT_MANAGER_REVIEW_INERT_BLOCK', undefined, () => runCheck(() => [], task));
  assert.ok(!isReviewBlock(result), 'expected no review block');
  assert.equal(inertExemptionPhrase(task), 'inert until');
});

test('a hub-child slice with an inert addition and no exemption phrase stays advisory when the mode is on', () => {
  const task = makeTask({ stacked: true });
  const result = withEnv('AGENT_MANAGER_REVIEW_INERT_BLOCK', 'on', () => runCheckWithInert(oneInertAddition, () => [], task));
  assert.ok(!isReviewBlock(result), 'expected no review block for a hub slice');
  assert.ok(JSON.stringify(task.history).includes('inert-addition check: 1 unreferenced'), 'expected an advisory inert-addition event');
});

test('a non-hub task saying "no caller yet" keeps an inert addition advisory when the mode is on', () => {
  const task = makeTask({ promptContext: { rawText: 'Feature Forge step 4: add the batch module, no caller yet' } });
  const result = withEnv('AGENT_MANAGER_REVIEW_INERT_BLOCK', 'on', () => runCheckWithInert(oneInertAddition, () => [], task));
  assert.ok(!isReviewBlock(result), 'expected no review block');
  assert.ok(JSON.stringify(task.history).includes('inert-addition check: 1 unreferenced'), 'expected an advisory inert-addition event');
});

test('inertExemptionPhrase reads only rawText and returns null when absent or empty', () => {
  assert.equal(inertExemptionPhrase(makeTask({ promptContext: { rawText: 'Foundation Only piece' } })), 'Foundation Only');
  assert.equal(inertExemptionPhrase(makeTask({ promptContext: { rawText: '   ' } })), null);
  assert.equal(inertExemptionPhrase(makeTask({ promptContext: undefined })), null);
  assert.equal(inertExemptionPhrase(makeTask({ promptContext: { rawText: 42 } })), null);
});

function chainTask(rawText, extra = {}) {
  return makeTask(Object.assign({ promptContext: { rawText } }, extra));
}

test('chain (A): step 1 of 3 that adds a module with no caller passes and its advisory line names the file', () => {
  const task = chainTask('Step 1 of 3 of a chain. Add the module first, move callers later.');
  const result = withEnv('AGENT_MANAGER_REVIEW_INERT_BLOCK', undefined, () => runCheck(() => [], task));
  assert.ok(!isReviewBlock(result), 'expected no review block');
  const advisory = task.history.filter((e) => e && e.stage === 'advisory' && JSON.stringify(e).includes(MODULE));
  assert.ok(advisory.length >= 1, 'expected an advisory history event naming ' + MODULE);
});

test('chain (B): step 3 of 3 with the same diff is blocked with the no-caller reason', () => {
  const task = chainTask('Step 3 of 3 of a chain. Remove the old path last.');
  const result = withEnv('AGENT_MANAGER_REVIEW_INERT_BLOCK', undefined, () => runCheck(() => [], task));
  assert.ok(isReviewBlock(result), 'expected a review block');
  assert.ok(result.blockedReason.includes('Blocked: unreferenced addition with no caller'), 'expected the no-caller reason');
});

test('chain (C): a chain note only in the draft response does not exempt, and a task with no note is blocked', () => {
  const draftOnly = chainTask('add a license override helper', {
    implementResponse: 'Step 1 of 3 of a chain. Add the module first.',
  });
  const r1 = withEnv('AGENT_MANAGER_REVIEW_INERT_BLOCK', undefined, () => runCheck(() => [], draftOnly));
  assert.ok(isReviewBlock(r1), 'draft-only note must not exempt');
  assert.equal(inertExemptionPhrase(draftOnly), null);

  const noNote = chainTask('add a license override helper');
  const r2 = withEnv('AGENT_MANAGER_REVIEW_INERT_BLOCK', undefined, () => runCheck(() => [], noNote));
  assert.ok(isReviewBlock(r2), 'task with no note must be blocked');
});

test('chain (D): a note that is not two integers with N < M is blocked', () => {
  const bad = [
    'Step one of three of a chain.',
    'Step 2 of 2 of a chain.',
    'Step 3 of 2 of a chain.',
    'Step 0 of 3 of a chain.',
    'Step 1 of a chain.',
  ];
  for (const rawText of bad) {
    const task = chainTask(rawText);
    assert.equal(inertExemptionPhrase(task), null, 'expected no exemption for: ' + rawText);
    const result = withEnv('AGENT_MANAGER_REVIEW_INERT_BLOCK', undefined, () => runCheck(() => [], task));
    assert.ok(isReviewBlock(result), 'expected a review block for: ' + rawText);
  }
});

test('chain boundary: N=1 and N=M-1 are exempt, N=0, N=M and N>M are not, through inertExemptionPhrase', () => {
  assert.equal(inertExemptionPhrase(chainTask('Step 1 of 3 of a chain.')), 'Step 1 of 3 of a chain');
  assert.equal(inertExemptionPhrase(chainTask('Step 2 of 3 of a chain.')), 'Step 2 of 3 of a chain');
  assert.equal(inertExemptionPhrase(chainTask('Step 3 of 3 of a chain.')), null);
  assert.equal(inertExemptionPhrase(chainTask('Step 0 of 3 of a chain.')), null);
  assert.equal(inertExemptionPhrase(chainTask('Step 4 of 2 of a chain.')), null);
});

test('chain (E): step 2 of 3 through the gate is not review-blocked and writes an advisory naming the module', () => {
  const task = chainTask('Step 2 of 3 of a chain. Wire the callers next.');
  const result = withEnv('AGENT_MANAGER_REVIEW_INERT_BLOCK', undefined, () => runCheck(() => [], task));
  assert.ok(!isReviewBlock(result), 'expected no review block for step 2 of 3');
  const advisory = task.history.filter((e) => e && e.stage === 'advisory' && JSON.stringify(e).includes(MODULE));
  assert.ok(advisory.length >= 1, 'expected an advisory history event naming ' + MODULE);
});
