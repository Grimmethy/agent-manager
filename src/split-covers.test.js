'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parentCriteria, splitCoverage, coverageReportLines, decisionRecorded, uncoveredBlockReason } = require('./split-covers.js');

const plan = 'PLAN:\n1. do it\nCRITERIA:\n- chips show on the page\n- rows have names\n- tests pass\n';
const task = (steps, extra = {}) => ({ planResponse: plan, promptContext: { rawText: 'Do the thing.' }, subTaskProposals: steps, ...extra });
const step = (title, covers) => ({ title, rawText: `${title} text`, ...(covers ? { covers } : {}) });

test('parentCriteria reads the task\'s own acceptanceCriteria first, then the plan\'s CRITERIA block, in the planner\'s order', () => {
  assert.deepEqual(parentCriteria(task([])), ['chips show on the page', 'rows have names', 'tests pass']);
  assert.deepEqual(parentCriteria(task([], { promptContext: { acceptanceCriteria: ['one', 'two'] } })), ['one', 'two']);
  assert.deepEqual(parentCriteria({ promptContext: {} }), []);
});

test('splitCoverage lines each parent line up with the steps that cover it and names the ones no step covers', () => {
  const cov = splitCoverage(task([step('helpers', [3]), step('builders', [2]), step('wiring', [2, 3])]));
  assert.deepEqual(cov.lines.map((l) => [l.n, l.steps]), [[1, []], [2, [2, 3]], [3, [1, 3]]]);
  assert.deepEqual(cov.uncovered, [{ n: 1, text: 'chips show on the page' }]);
  assert.deepEqual(cov.unknown, []);
});

test('splitCoverage names a step that covers a line the parent does not have', () => {
  const cov = splitCoverage(task([step('a', [1, 9]), step('b', [])]));
  assert.deepEqual(cov.unknown, [{ step: 1, n: 9 }]);
  assert.deepEqual(cov.uncovered.map((u) => u.n), [2, 3]);
});

test('splitCoverage is null for an older plan (no step says what it covers), a single step, or a parent with no lines', () => {
  assert.equal(splitCoverage(task([step('a'), step('b')])), null);
  assert.equal(splitCoverage(task([step('a', [1])])), null);
  assert.equal(splitCoverage({ promptContext: {}, subTaskProposals: [step('a', [1]), step('b', [2])] }), null);
});

test('splitCoverage reads proposals kept as a JSON string', () => {
  const cov = splitCoverage(task(JSON.stringify([step('a', [1, 2, 3]), step('b', [])])));
  assert.deepEqual(cov.uncovered, []);
});

test('coverageReportLines is empty when there is nothing to line up, and lists every line with its steps otherwise', () => {
  assert.deepEqual(coverageReportLines(task([step('a'), step('b')]), false), []);
  const out = coverageReportLines(task([step('a', [1, 3]), step('b', [3])]), false);
  assert.match(out[1], /PARENT ACCEPTANCE LINES/);
  assert.equal(out[2], '1. chips show on the page -> step 1');
  assert.equal(out[3], '2. rows have names -> NOT COVERED BY ANY STEP');
  assert.equal(out[4], '3. tests pass -> step 1, 2');
  assert.match(out[5], /^COVERAGE GAP: line 2 is covered by no step/);
  assert.doesNotMatch(out[5], /HUMAN DESIGN DECISION/);
});

test('with a recorded decision in the request the gap line says a moved line is not a gap', () => {
  const out = coverageReportLines(task([step('a', [1]), step('b', [3])]), true);
  assert.match(out[out.length - 1], /HUMAN DESIGN DECISION.*not a gap/);
});

test('a split with every line covered has no gap line', () => {
  const out = coverageReportLines(task([step('a', [1, 2]), step('b', [3])]), false);
  assert.equal(out.some((l) => /COVERAGE GAP/.test(l)), false);
});

test('a step naming a line the parent lacks is reported', () => {
  const out = coverageReportLines(task([step('a', [1, 2, 3, 7]), step('b', [])]), false);
  assert.ok(out.includes('Step 1 says it covers line 7, which the parent does not have.'));
});

const split = (steps, extra = {}) => task(steps, { adhocResolution: 'decompose', ...extra });

test('decisionRecorded is true only when the request text carries a HUMAN DESIGN DECISION', () => {
  assert.equal(decisionRecorded({ promptContext: { rawText: 'x\n\nHUMAN DESIGN DECISION (2026-12-15): y' } }), true);
  assert.equal(decisionRecorded({ promptContext: { body: 'HUMAN DESIGN DECISION' } }), true);
  assert.equal(decisionRecorded({ promptContext: { rawText: 'x\n\nANSWER FROM A CHAT (c, t): y' } }), true);
  assert.equal(decisionRecorded({ promptContext: { rawText: 'plain' } }), false);
  assert.equal(decisionRecorded(null), false);
});

test('uncoveredBlockReason names the uncovered lines of a decompose whose steps say what they cover', () => {
  const reason = uncoveredBlockReason(split([step('a', [3]), step('b', [3])]));
  assert.match(reason, /^Deterministic gate: split-covers/);
  assert.match(reason, /these acceptance lines of the parent task are covered by no step/);
  assert.match(reason, /1\. chips show on the page \| 2\. rows have names/);
  assert.match(uncoveredBlockReason(split([step('a', [1, 2]), step('b', [])])), /^Deterministic gate: split-covers -- this acceptance line of the parent task is covered by no step.*3\. tests pass/);
});

test('uncoveredBlockReason is null when every line is covered, for an older plan, for a recorded decision, and when the task is not a decompose', () => {
  assert.equal(uncoveredBlockReason(split([step('a', [1, 2]), step('b', [3])])), null);
  assert.equal(uncoveredBlockReason(split([step('a'), step('b')])), null);
  assert.equal(uncoveredBlockReason(split([step('a', [3]), step('b', [])], { promptContext: { rawText: 'x\nHUMAN DESIGN DECISION (d): moved' } })), null);
  assert.equal(uncoveredBlockReason(task([step('a', [3]), step('b', [])])), null, 'adhocResolution is not decompose');
  assert.equal(uncoveredBlockReason(null), null);
});
