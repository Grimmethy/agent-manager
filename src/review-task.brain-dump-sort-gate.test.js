'use strict';

// HUB1273 (1/3): unit tests for brainDumpSortCritiqueGate in review-task.js.
// Pure function: no model, no network, no stubs.
//
// Run: node --test src/review-task.brain-dump-sort-gate.test.js

process.env.AGENT_MANAGER_REPO_ROOT = require('os').tmpdir();

const test = require('node:test');
const assert = require('node:assert/strict');
const { brainDumpSortCritiqueGate } = require('./review-task');

test('exact brain_dump_sort domain with gated.early falsy skips the critique', () => {
  const r = brainDumpSortCritiqueGate({ domain: 'brain_dump_sort' }, { trimmedImplResponse: 'x' });
  assert.deepEqual(r, { skipCritique: true });
});

test('exact brain_dump_sort with gated.early undefined also skips', () => {
  const r = brainDumpSortCritiqueGate({ domain: 'brain_dump_sort' }, {});
  assert.deepEqual(r, { skipCritique: true });
});

test('brain_dump_sort with gated.early truthy does not skip', () => {
  const r = brainDumpSortCritiqueGate({ domain: 'brain_dump_sort' }, { early: { verdict: 'blocked' } });
  assert.deepEqual(r, { skipCritique: false });
});

test('a domain that only contains brain_dump_sort does not skip', () => {
  const r = brainDumpSortCritiqueGate({ domain: 'brain_dump_sort_v2' }, { trimmedImplResponse: 'x' });
  assert.deepEqual(r, { skipCritique: false });
});

test('a missing gated object does not skip', () => {
  assert.deepEqual(brainDumpSortCritiqueGate({ domain: 'brain_dump_sort' }, undefined), { skipCritique: false });
  assert.deepEqual(brainDumpSortCritiqueGate({ domain: 'brain_dump_sort' }, null), { skipCritique: false });
});

test('a non-brain_dump_sort domain does not skip', () => {
  const r = brainDumpSortCritiqueGate({ domain: 'adhoc' }, { trimmedImplResponse: 'x' });
  assert.deepEqual(r, { skipCritique: false });
});

test('the gate is pure: same inputs give the same result on repeat calls', () => {
  const task = { domain: 'brain_dump_sort' };
  const gated = { trimmedImplResponse: 'x' };
  const a = brainDumpSortCritiqueGate(task, gated);
  const b = brainDumpSortCritiqueGate(task, gated);
  assert.deepEqual(a, b);
  assert.equal(task.domain, 'brain_dump_sort');
});
