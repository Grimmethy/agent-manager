'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { checkDecomposeCoverage, findMissingCoverage, requestRequirements, coverageRuleText, namedIn, COVERAGE_RULE } = require('./decompose-coverage.js');
const { runDecomposeStructureCheck } = require('./decompose-structure-check.js');
const { buildWriteAgenticPrompt } = require('./local-agentic-write-draft.js');

const REQUEST = 'WANTED: rank the entries. Failure states: the order route refuses the write and nothing moves; the rank sync to the dashboard fails and the log says so. Live check: file a scratch entry and see one moves line.';
const mkTask = (extra = {}) => ({ id: 't1', title: 'ranking', promptContext: { rawText: REQUEST }, ...extra });
const piece = (title, rawText) => ({ title, rawText });
const P_ROUTE = piece('route', 'Handle the case where the order route refuses the write and nothing moves: log the refusal. Files: src/a.js');
const P_SYNC = piece('sync', 'When the rank sync to the dashboard fails, the log says so. Files: src/b.js');
const P_LIVE = piece('live', 'Live check: file a scratch entry and see one moves line. Files: src/c.js');
const wrap = (arr) => `RESOLUTION: decompose\n\`\`\`json\n${JSON.stringify(arr)}\n\`\`\``;

test('requestRequirements reads the failure states and the live check from the request text', () => {
  const r = requestRequirements(mkTask());
  assert.equal(r.failureStates.length, 2);
  assert.match(r.failureStates[0], /order route refuses the write/);
  assert.match(r.failureStates[1], /rank sync to the dashboard fails/);
  assert.deepEqual(r.liveChecks, ['file a scratch entry and see one moves line']);
});

test('a request with neither line has nothing to check', () => {
  const t = { promptContext: { rawText: 'Just do the thing.' } };
  assert.deepEqual(requestRequirements(t), { failureStates: [], liveChecks: [] });
  assert.equal(checkDecomposeCoverage(t, [piece('x', 'y')]), null);
});

test('a split covering one of two failure states is sent back naming the other', () => {
  const r = checkDecomposeCoverage(mkTask({ promptContext: { rawText: REQUEST.replace(/ Live check:.*$/, '') } }), [P_ROUTE]);
  assert.equal(r.verdict, 'blocked');
  assert.equal(r.markSentBack, true);
  assert.match(r.reason, /rank sync to the dashboard fails/);
  assert.doesNotMatch(r.reason, /order route refuses/);
});

test('a split that covers both failure states and the live check passes', () => {
  assert.equal(checkDecomposeCoverage(mkTask(), [P_ROUTE, P_SYNC, P_LIVE]), null);
});

test('a missing live check is named too', () => {
  const r = checkDecomposeCoverage(mkTask(), [P_ROUTE, P_SYNC]);
  assert.equal(r.verdict, 'blocked');
  assert.match(r.reason, /live check "file a scratch entry/);
});

test('sent back once: the second split with the same gap passes with an advisory', () => {
  const r = checkDecomposeCoverage(mkTask({ decomposeCoverageSentBack: true }), [P_ROUTE]);
  assert.equal(r.verdict, 'pass');
  assert.match(r.advisories[0], /already sent back once/);
});

test('an item named in two pieces passes with an advisory, not a refusal', () => {
  const r = checkDecomposeCoverage(mkTask(), [P_ROUTE, P_SYNC, P_LIVE, piece('dup', 'the rank sync to the dashboard fails and the log says so')]);
  assert.equal(r.verdict, 'pass');
  assert.match(r.advisories[0], /more than one piece/);
});

test('a piece without rawText names nothing and does not throw', () => {
  const { missing } = findMissingCoverage(mkTask(), [{ title: 'x' }, null, P_ROUTE]);
  assert.equal(missing.length, 2);
});

test('namedIn: verbatim, or 70 percent of the words', () => {
  assert.equal(namedIn('route refuses the write', 'the Route refuses the write!'), true);
  assert.equal(namedIn('route refuses the write nothing moves', 'route refuses write'), false);
  assert.equal(namedIn('route refuses the write nothing moves', 'route refuses write and nothing moves'), true);
});

test('the kill switch turns the check off', () => {
  process.env.AGENT_MANAGER_DECOMPOSE_COVERAGE_CHECK = 'false';
  try { assert.equal(checkDecomposeCoverage(mkTask(), [P_ROUTE]), null); } finally { delete process.env.AGENT_MANAGER_DECOMPOSE_COVERAGE_CHECK; }
});

test('the structure gate blocks a split that drops a named item and marks the task send-back', () => {
  const g = runDecomposeStructureCheck(mkTask(), wrap([P_ROUTE, P_SYNC]));
  assert.equal(g.verdict, 'blocked');
  assert.equal(g.markCoverageSentBack, true);
  assert.match(g.reason, /^Decompose coverage:/);
});

test('the structure gate passes a full split, and passes a repeat split with an advisory', () => {
  assert.equal(runDecomposeStructureCheck(mkTask(), wrap([P_ROUTE, P_SYNC, P_LIVE])), null);
  const g = runDecomposeStructureCheck(mkTask({ decomposeCoverageSentBack: true }), wrap([P_ROUTE]));
  assert.equal(g.verdict, 'pass');
  assert.match(g.advisories[0], /already sent back once/);
});

test('the decompose prompt names the rule and the request items', () => {
  const p = buildWriteAgenticPrompt(mkTask());
  assert.ok(p.includes(COVERAGE_RULE));
  assert.match(p, /failure state 2: the rank sync to the dashboard fails/);
  assert.match(p, /live check: file a scratch entry/);
  assert.equal(coverageRuleText({ promptContext: { rawText: 'plain' } }), COVERAGE_RULE);
});
