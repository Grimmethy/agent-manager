'use strict';

// Duplicate-of retire is gated on shared file targets (sharedFileTargets). Uses node:test.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { classifyStaleTask } = require('../src/adhoc-staleness-flag.js');

function candidateFor(task, other, state) {
  return {
    task,
    reasons: ['duplicate-of'],
    evidence: ['token overlap'],
    duplicateOf: { id: other.id, state, sim: 0.8, record: other },
    touchedFiles: [],
  };
}

// Fixture A: ~76% overlap, different Files lines -> no retire, low confidence.
test('fixture A: different file targets give low confidence, not retire', () => {
  const task = { id: 'adhoc-a-1', title: 'Tighten widget parser', promptContext: { newFile: 'src/widget-a.js' } };
  const other = { id: 'adhoc-a-2', title: 'Tighten widget parser', promptContext: { newFile: 'src/widget-b.js' } };
  for (const state of ['done', 'pending']) {
    const flag = classifyStaleTask(candidateFor(task, other, state), '');
    assert.ok(flag, `flag expected for state ${state}`);
    assert.notEqual(flag.disposition, 'retire');
    assert.equal(flag.confidence, 'low');
    assert.ok(flag.reason.includes('similar text, different files'));
  }
});

// Fixture B: same Files line, high overlap -> retire, high for done and medium for live.
test('fixture B: shared file target gives retire (high for done, medium for live)', () => {
  const task = { id: 'adhoc-b-1', title: 'Tighten widget parser', promptContext: { newFile: 'src/widget.js' } };
  const other = { id: 'adhoc-b-2', title: 'Tighten widget parser', promptContext: { newFile: 'src/widget.js' } };
  const done = classifyStaleTask(candidateFor(task, other, 'done'), '');
  assert.equal(done.disposition, 'retire');
  assert.equal(done.confidence, 'high');
  const live = classifyStaleTask(candidateFor(task, other, 'pending'), '');
  assert.equal(live.disposition, 'retire');
  assert.equal(live.confidence, 'medium');
});

// Fixture C: no Files lines at all -> never retire.
test('fixture C: record with no file targets is never rated retire', () => {
  const task = { id: 'adhoc-c-1', title: 'Tighten widget parser' };
  const other = { id: 'adhoc-c-2', title: 'Tighten widget parser' };
  for (const state of ['done', 'pending']) {
    const flag = classifyStaleTask(candidateFor(task, other, state), '');
    assert.ok(!flag || flag.disposition !== 'retire', `no retire expected for state ${state}`);
  }
});
