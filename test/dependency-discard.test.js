'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { discardActionsFor, applyDiscardActions } = require('../src/dependency-discard.js');
const { dependencyState } = require('../src/dependency-release.js');

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dependency-discard-'));
  for (const d of ['adhoc', 'pending', 'done']) {
    fs.mkdirSync(path.join(root, 'queue', d), { recursive: true });
  }
  return root;
}

function writeRecord(root, state, id, data) {
  fs.writeFileSync(path.join(root, 'queue', state, `${id}.json`), JSON.stringify({ id, ...data }, null, 2));
}

function readRecord(root, state, id) {
  return JSON.parse(fs.readFileSync(path.join(root, 'queue', state, `${id}.json`), 'utf8'));
}

function released(root, depId) {
  return dependencyState(root, depId, { repoRoot: null }).released;
}

test('merged replacement: dependent is repointed and the replacement reads as claimable', () => {
  const root = makeFixture();
  writeRecord(root, 'adhoc', 'task-x', { dependsOn: ['dep-a'], title: 'dependent' });
  writeRecord(root, 'done', 'adhoc-redo-1', {
    mergedAt: '2026-12-01T00:00:00.000Z',
    promptContext: { raisedFrom: 'replacement for agent/dep-a' },
  });
  assert.equal(released(root, 'dep-a'), true, 'replacement lookup releases dep-a before the discard');

  const actions = discardActionsFor(root, 'dep-a', { reason: 'wrong approach' });
  assert.deepEqual(actions, [
    { type: 'repoint', taskId: 'task-x', from: 'dep-a', to: 'adhoc-redo-1', reason: 'wrong approach' },
  ]);
  applyDiscardActions(root, actions);

  const dependent = readRecord(root, 'adhoc', 'task-x');
  assert.deepEqual(dependent.dependsOn, ['adhoc-redo-1']);
  assert.equal(released(root, 'adhoc-redo-1'), true);
});

test('unmerged replacement: dependent is repointed and stays unreleased', () => {
  const root = makeFixture();
  writeRecord(root, 'pending', 'task-y', { dependsOn: ['dep-b'], title: 'dependent' });
  writeRecord(root, 'adhoc', 'adhoc-redo-2', {
    promptContext: { raisedFrom: 'replacement for agent/dep-b' },
  });

  const actions = discardActionsFor(root, 'dep-b', { reason: 'superseded', replacementId: 'adhoc-redo-2' });
  assert.deepEqual(actions, [
    { type: 'repoint', taskId: 'task-y', from: 'dep-b', to: 'adhoc-redo-2', reason: 'superseded' },
  ]);
  applyDiscardActions(root, actions);

  const dependent = readRecord(root, 'pending', 'task-y');
  assert.deepEqual(dependent.dependsOn, ['adhoc-redo-2']);
  assert.equal(released(root, 'adhoc-redo-2'), false);
});

test('no replacement: dependent goes to needs-clarification with the step name and reason in history', () => {
  const root = makeFixture();
  writeRecord(root, 'adhoc', 'task-z', { dependsOn: ['dep-c'], status: 'pending', title: 'dependent' });

  const actions = discardActionsFor(root, 'dep-c', { reason: 'branch abandoned by reviewer' });
  assert.deepEqual(actions, [
    { type: 'clarify', taskId: 'task-z', stepId: 'dep-c', reason: 'branch abandoned by reviewer' },
  ]);
  applyDiscardActions(root, actions);

  const dependent = readRecord(root, 'adhoc', 'task-z');
  assert.equal(dependent.status, 'needs-clarification');
  const history = JSON.stringify(dependent.history || []);
  assert.ok(history.includes('dep-c'), 'history names the discarded step');
  assert.ok(history.includes('branch abandoned by reviewer'), 'history carries the discard reason');
});

test('step with no dependents: returns [] and writes no file', () => {
  const root = makeFixture();
  writeRecord(root, 'adhoc', 'unrelated', { dependsOn: ['other-step'], title: 'not a dependent' });
  const before = fs.readdirSync(path.join(root, 'queue', 'adhoc')).sort();
  const beforeText = fs.readFileSync(path.join(root, 'queue', 'adhoc', 'unrelated.json'), 'utf8');

  const actions = discardActionsFor(root, 'nobody-depends-on-me', { reason: 'discarded' });
  assert.deepEqual(actions, []);
  applyDiscardActions(root, actions);

  assert.deepEqual(fs.readdirSync(path.join(root, 'queue', 'adhoc')).sort(), before);
  assert.equal(fs.readFileSync(path.join(root, 'queue', 'adhoc', 'unrelated.json'), 'utf8'), beforeText);
  assert.equal(fs.existsSync(path.join(root, 'queue', 'pending')), true);
  assert.deepEqual(fs.readdirSync(path.join(root, 'queue', 'pending')), []);
});

test('dependents in adhoc, pending, needs-clarification and blocked are each repointed in place; coordinating is skipped', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dependency-discard-states-'));
  for (const d of ['adhoc', 'pending', 'needs-clarification', 'blocked', 'coordinating', 'done']) {
    fs.mkdirSync(path.join(root, 'queue', d), { recursive: true });
  }
  writeRecord(root, 'adhoc', 't-adhoc', { dependsOn: ['dep-d'], title: 'in adhoc' });
  writeRecord(root, 'pending', 't-pending', { dependsOn: ['dep-d'], title: 'in pending' });
  writeRecord(root, 'needs-clarification', 't-clar', { dependsOn: ['dep-d'], title: 'in needs-clarification' });
  writeRecord(root, 'blocked', 't-blocked', { dependsOn: ['dep-d'], title: 'in blocked' });
  writeRecord(root, 'coordinating', 't-hub', { dependsOn: ['dep-d'], title: 'hub record' });

  const actions = discardActionsFor(root, 'dep-d', { reason: 'superseded', replacementId: 'adhoc-redo-3' });
  assert.deepEqual(
    actions.map((a) => a.taskId).sort(),
    ['t-adhoc', 't-blocked', 't-clar', 't-pending'],
  );
  assert.ok(actions.every((a) => a.type === 'repoint' && a.to === 'adhoc-redo-3'));
  applyDiscardActions(root, actions);

  for (const [state, id] of [
    ['adhoc', 't-adhoc'],
    ['pending', 't-pending'],
    ['needs-clarification', 't-clar'],
    ['blocked', 't-blocked'],
  ]) {
    assert.ok(fs.existsSync(path.join(root, 'queue', state, `${id}.json`)), `${id} stays in ${state}`);
    assert.deepEqual(readRecord(root, state, id).dependsOn, ['adhoc-redo-3']);
  }
  assert.deepEqual(readRecord(root, 'coordinating', 't-hub').dependsOn, ['dep-d']);
});
