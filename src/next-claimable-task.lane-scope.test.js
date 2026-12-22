'use strict';

// Unit tests for lane scope filtering (src/lane-scope-filter.js).
// Exercises taskMatchesScope and scopeSkipReason across pinned exemption,
// no-constraint, project allowlist, raisedFrom prefix, opts fallback,
// combined constraints, and edge cases.

const test = require('node:test');
const assert = require('node:assert/strict');
const { taskMatchesScope, scopeSkipReason } = require('./lane-scope-filter.js');

function makeScopeLane(overrides = {}) {
  return { projects: [], raisedFromPrefix: [], ...overrides };
}

function makeTask(overrides = {}) {
  return { raisedFrom: '', project: '', ...overrides };
}

// --- taskMatchesScope: pinned worker exemption ---
test('pinned worker exempt: returns true regardless of constraints', () => {
  const lane = makeScopeLane({ projects: ['other'], raisedFromPrefix: ['x/'] });
  const task = makeTask({ project: 'wrong', raisedFrom: 'y/z', pinnedWorker: 'inst-1' });
  assert.equal(taskMatchesScope({ scopeLane: lane, task, instanceId: 'inst-1' }), true);
});

test('pinned worker exempt: pinnedWorker !== instanceId means not exempt', () => {
  const lane = makeScopeLane({ projects: ['foo'] });
  const task = makeTask({ project: 'bar', raisedFrom: 'a/b', pinnedWorker: 'other' });
  assert.equal(taskMatchesScope({ scopeLane: lane, task, instanceId: 'inst-1' }), false);
});

// --- taskMatchesScope: no constraints ---
test('no constraints at all: matches every task', () => {
  const lane = makeScopeLane({});
  const task = makeTask({ project: '', raisedFrom: '' });
  assert.equal(taskMatchesScope({ scopeLane: lane, task, instanceId: 'i' }), true);
});

test('empty projects + empty raisedFromPrefix arrays: matches', () => {
  const lane = makeScopeLane({ projects: [], raisedFromPrefix: [] });
  const task = makeTask({ project: 'x', raisedFrom: 'y/z' });
  assert.equal(taskMatchesScope({ scopeLane: lane, task, instanceId: 'i' }), true);
});

// --- taskMatchesScope: missing project field ---
test('constraints exist but task.project missing: returns false', () => {
  const lane = makeScopeLane({ projects: ['foo'] });
  const task = makeTask({ project: null, raisedFrom: 'a/b' });
  assert.equal(taskMatchesScope({ scopeLane: lane, task, instanceId: 'i' }), false);
});

// --- taskMatchesScope: missing raisedFrom field ---
test('constraints exist but task.raisedFrom missing: returns false', () => {
  const lane = makeScopeLane({ raisedFromPrefix: ['a/'] });
  const task = makeTask({ project: 'foo', raisedFrom: null });
  assert.equal(taskMatchesScope({ scopeLane: lane, task, instanceId: 'i' }), false);
});

// --- taskMatchesScope: project allowlist match ---
test('project allowlist match: task project in lane projects', () => {
  const lane = makeScopeLane({ projects: ['alpha', 'beta'] });
  const task = makeTask({ raisedFrom: 'x/y' });
  assert.equal(taskMatchesScope({ scopeLane: lane, task, instanceId: 'i', project: 'beta' }), true);
});

// --- taskMatchesScope: project allowlist mismatch ---
test('project allowlist mismatch: task project not in lane projects', () => {
  const lane = makeScopeLane({ projects: ['alpha'] });
  const task = makeTask({ project: 'beta', raisedFrom: 'x/y' });
  assert.equal(taskMatchesScope({ scopeLane: lane, task, instanceId: 'i' }), false);
});

// --- taskMatchesScope: raisedFrom prefix allowlist match ---
test('raisedFromPrefix match: raisedFrom starts with allowed prefix', () => {
  const lane = makeScopeLane({ raisedFromPrefix: ['hub/issue', 'pr/'] });
  const task = makeTask({ raisedFrom: 'hub/issue/42' });
  assert.equal(taskMatchesScope({ scopeLane: lane, task, instanceId: 'i', project: 'x' }), true);
});

// --- taskMatchesScope: raisedFrom prefix allowlist mismatch ---
test('raisedFromPrefix mismatch: raisedFrom does not start with any allowed prefix', () => {
  const lane = makeScopeLane({ raisedFromPrefix: ['hub/issue'] });
  const task = makeTask({ project: 'x', raisedFrom: 'pr/123' });
  assert.equal(taskMatchesScope({ scopeLane: lane, task, instanceId: 'i' }), false);
});

// --- taskMatchesScope: opts raisedFromPrefix fallback ---
test('opts raisedFromPrefix fallback: lane has no raisedFromPrefix, opts provides one', () => {
  const lane = makeScopeLane({ raisedFromPrefix: [] });
  const task = makeTask({ raisedFrom: 'opt/prefix/1' });
  assert.equal(taskMatchesScope({ scopeLane: lane, task, instanceId: 'i', raisedFromPrefix: ['opt/prefix'], project: 'x' }), true);
});

test('opts raisedFromPrefix fallback: opts prefix does not match', () => {
  const lane = makeScopeLane({ raisedFromPrefix: [] });
  const task = makeTask({ project: 'x', raisedFrom: 'other/prefix/1' });
  assert.equal(taskMatchesScope({ scopeLane: lane, task, instanceId: 'i', raisedFromPrefix: ['opt/prefix'] }), false);
});

test('lane raisedFromPrefix wins over opts raisedFromPrefix', () => {
  const lane = makeScopeLane({ raisedFromPrefix: ['lane/prefix'] });
  const task = makeTask({ raisedFrom: 'lane/prefix/1' });
  assert.equal(taskMatchesScope({ scopeLane: lane, task, instanceId: 'i', raisedFromPrefix: ['opt/prefix'], project: 'x' }), true);
});

// --- taskMatchesScope: combined constraints ---
test('combined: both project and raisedFrom must match', () => {
  const lane = makeScopeLane({ projects: ['alpha'], raisedFromPrefix: ['hub/'] });
  const task = makeTask({ raisedFrom: 'hub/1' });
  assert.equal(taskMatchesScope({ scopeLane: lane, task, instanceId: 'i', project: 'alpha' }), true);
});

test('combined: project matches but raisedFrom does not', () => {
  const lane = makeScopeLane({ projects: ['alpha'], raisedFromPrefix: ['hub/'] });
  const task = makeTask({ project: 'alpha', raisedFrom: 'pr/1' });
  assert.equal(taskMatchesScope({ scopeLane: lane, task, instanceId: 'i' }), false);
});

test('combined: raisedFrom matches but project does not', () => {
  const lane = makeScopeLane({ projects: ['alpha'], raisedFromPrefix: ['hub/'] });
  const task = makeTask({ raisedFrom: 'hub/1' });
  assert.equal(taskMatchesScope({ scopeLane: lane, task, instanceId: 'i', project: 'beta' }), false);
});

// --- taskMatchesScope: edge cases ---
test('scopeLane is null: returns true (no filtering)', () => {
  const task = makeTask({ project: 'x', raisedFrom: 'y/z' });
  assert.equal(taskMatchesScope({ scopeLane: null, task, instanceId: 'i' }), true);
});

test('task is null: returns true (no filtering)', () => {
  const lane = makeScopeLane({ projects: ['a'] });
  assert.equal(taskMatchesScope({ scopeLane: lane, task: null, instanceId: 'i' }), true);
});

test('task is not an object: returns true (no filtering)', () => {
  const lane = makeScopeLane({ projects: ['a'] });
  assert.equal(taskMatchesScope({ scopeLane: lane, task: 'string', instanceId: 'i' }), true);
});

test('scopeLane.projects is undefined: raisedFromPrefix still constrains', () => {
  const lane = makeScopeLane({ projects: undefined, raisedFromPrefix: ['a/'] });
  const task = makeTask({ raisedFrom: 'a/b' });
  assert.equal(taskMatchesScope({ scopeLane: lane, task, instanceId: 'i', project: 'x' }), true);
});

// --- scopeSkipReason ---
test('scopeSkipReason: returns scope-raisedfrom-missing when taskProject is null', () => {
  const lane = makeScopeLane({ projects: ['a'] });
  const task = makeTask({ project: null, raisedFrom: 'a/b' });
  assert.equal(scopeSkipReason({ scopeLane: lane, task, project: null }), 'scope-raisedfrom-missing');
});

test('scopeSkipReason: returns scope-project-mismatch on project mismatch', () => {
  const lane = makeScopeLane({ projects: ['a'] });
  const task = makeTask({ project: 'b', raisedFrom: 'x/y' });
  assert.equal(scopeSkipReason({ scopeLane: lane, task, raisedFromPrefix: [], project: 'b' }), 'scope-project-mismatch');
});

test('scopeSkipReason: returns scope-raisedfrom-mismatch on prefix mismatch', () => {
  const lane = makeScopeLane({ raisedFromPrefix: ['a/'] });
  const task = makeTask({ project: 'x', raisedFrom: 'b/c' });
  assert.equal(scopeSkipReason({ scopeLane: lane, task, raisedFromPrefix: ['a/'], project: 'x' }), 'scope-raisedfrom-mismatch');
});

test('scopeSkipReason: returns scope-match when no constraints', () => {
  const lane = makeScopeLane({});
  const task = makeTask({ project: 'x', raisedFrom: 'y/z' });
  assert.equal(scopeSkipReason({ scopeLane: lane, task, raisedFromPrefix: [], project: 'x' }), 'scope-match');
});

test('scopeSkipReason: returns scope-match when scopeLane is null', () => {
  const task = makeTask({ project: 'x', raisedFrom: 'y/z' });
  assert.equal(scopeSkipReason({ scopeLane: null, task, raisedFromPrefix: [], project: 'x' }), 'scope-match');
});
