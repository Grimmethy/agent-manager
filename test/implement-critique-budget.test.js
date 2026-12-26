'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { computeImplementBudget } = require('../src/lib/implement-critique.js');

const TINY_PLAN = 'QUERY: a\nQUERY: b';
const LARGE_EVIDENCE = 'x'.repeat(26000);

for (const source of ['pipeline_forensics', 'pipeline_debrief']) {
  test(`${source}: tiny plan with large evidence gets a budget above the 2800 floor`, () => {
    const task = { source, planResponse: TINY_PLAN, promptContext: { evidenceText: LARGE_EVIDENCE } };
    const budget = computeImplementBudget(task, '');
    assert.ok(budget.implNumPredict > 2800, `expected > 2800, got ${budget.implNumPredict}`);
  });
}

test('a source outside the whole-doc set keeps the 2800 floor for a tiny plan', () => {
  const task = { source: 'backlog_fulfillment', planResponse: TINY_PLAN, promptContext: { evidenceText: LARGE_EVIDENCE } };
  const budget = computeImplementBudget(task, '');
  assert.strictEqual(budget.implNumPredict, 2800);
});
