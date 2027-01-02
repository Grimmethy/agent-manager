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

test('excluded states: coordinating and done records naming the step are left byte-identical', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dependency-discard-excluded-'));
  for (const d of ['adhoc', 'done', 'coordinating']) {
    fs.mkdirSync(path.join(root, 'queue', d), { recursive: true });
  }
  writeRecord(root, 'adhoc', 't-live', { dependsOn: ['dep-e'], title: 'live' });
  writeRecord(root, 'coordinating', 't-coord', { dependsOn: ['dep-e'], title: 'hub' });
  writeRecord(root, 'done', 't-done', { dependsOn: ['dep-e'], title: 'finished' });
  const coordBefore = fs.readFileSync(path.join(root, 'queue', 'coordinating', 't-coord.json'), 'utf8');
  const doneBefore = fs.readFileSync(path.join(root, 'queue', 'done', 't-done.json'), 'utf8');

  const actions = discardActionsFor(root, 'dep-e', { reason: 'superseded', replacementId: 'adhoc-redo-e' });
  assert.deepEqual(actions.map((a) => a.taskId), ['t-live']);
  applyDiscardActions(root, actions);

  assert.equal(fs.readFileSync(path.join(root, 'queue', 'coordinating', 't-coord.json'), 'utf8'), coordBefore);
  assert.equal(fs.readFileSync(path.join(root, 'queue', 'done', 't-done.json'), 'utf8'), doneBefore);
  assert.deepEqual(readRecord(root, 'adhoc', 't-live').dependsOn, ['adhoc-redo-e']);
});

test('blocked and needs-clarification dependents are included and sent to clarify when no replacement exists', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dependency-discard-clarify-'));
  for (const d of ['adhoc', 'pending', 'blocked', 'needs-clarification', 'done']) {
    fs.mkdirSync(path.join(root, 'queue', d), { recursive: true });
  }
  writeRecord(root, 'blocked', 't-blk', { dependsOn: ['dep-f'], status: 'blocked', title: 'b' });
  writeRecord(root, 'needs-clarification', 't-nc', { dependsOn: ['dep-f'], status: 'needs-clarification', title: 'n' });

  const actions = discardActionsFor(root, 'dep-f', { reason: 'gone' });
  assert.deepEqual(actions.map((a) => a.taskId).sort(), ['t-blk', 't-nc']);
  assert.ok(actions.every((a) => a.type === 'clarify' && a.stepId === 'dep-f' && a.reason === 'gone'));
  applyDiscardActions(root, actions);

  assert.equal(readRecord(root, 'blocked', 't-blk').status, 'needs-clarification');
  assert.equal(readRecord(root, 'needs-clarification', 't-nc').status, 'needs-clarification');
});

test('repoint keeps other dependsOn entries in order, keeps status, and ignores near-miss ids', () => {
  const root = makeFixture();
  writeRecord(root, 'done', 'adhoc-redo-g', {
    mergedAt: '2026-12-01T00:00:00.000Z',
    promptContext: { raisedFrom: 'replacement for agent/dep-g' },
  });
  writeRecord(root, 'adhoc', 't-shape', { dependsOn: ['other-x', 'dep-g'], status: 'pending', title: 'shape' });
  writeRecord(root, 'adhoc', 't-near', { dependsOn: ['dep-g-2'], status: 'pending', title: 'near miss' });
  const nearBefore = fs.readFileSync(path.join(root, 'queue', 'adhoc', 't-near.json'), 'utf8');

  const actions = discardActionsFor(root, 'dep-g', { reason: 'r' });
  assert.deepEqual(actions, [{ type: 'repoint', taskId: 't-shape', from: 'dep-g', to: 'adhoc-redo-g', reason: 'r' }]);
  applyDiscardActions(root, actions);

  const shaped = readRecord(root, 'adhoc', 't-shape');
  assert.deepEqual(shaped.dependsOn, ['other-x', 'adhoc-redo-g']);
  assert.equal(shaped.status, 'pending');
  assert.equal(fs.readFileSync(path.join(root, 'queue', 'adhoc', 't-near.json'), 'utf8'), nearBefore);
});

test('a merged replacement wins over verdict.replacementId; without one, verdict.replacementId is used', () => {
  const merged = makeFixture();
  writeRecord(merged, 'done', 'adhoc-redo-h', {
    mergedAt: '2026-12-01T00:00:00.000Z',
    promptContext: { raisedFrom: 'replacement for agent/dep-h' },
  });
  writeRecord(merged, 'adhoc', 't-h', { dependsOn: ['dep-h'], title: 'h' });
  const won = discardActionsFor(merged, 'dep-h', { reason: 'r', replacementId: 'adhoc-other' });
  assert.deepEqual(won.map((a) => a.to), ['adhoc-redo-h']);

  const unmerged = makeFixture();
  writeRecord(unmerged, 'adhoc', 't-i', { dependsOn: ['dep-i'], title: 'i' });
  const named = discardActionsFor(unmerged, 'dep-i', { reason: 'r', replacementId: 'adhoc-redo-i' });
  assert.deepEqual(named, [{ type: 'repoint', taskId: 't-i', from: 'dep-i', to: 'adhoc-redo-i', reason: 'r' }]);
});

test('missing reason falls back to no reason given in history; a padded step still matches; a blank step matches nothing', () => {
  const root = makeFixture();
  writeRecord(root, 'adhoc', 't-r', { dependsOn: ['dep-j'], title: 'r' });
  assert.equal(discardActionsFor(root, ' dep-j ', {}).length, 1);

  const actions = discardActionsFor(root, 'dep-j', {});
  assert.deepEqual(actions, [{ type: 'clarify', taskId: 't-r', stepId: 'dep-j', reason: '' }]);
  applyDiscardActions(root, actions);
  const history = JSON.stringify(readRecord(root, 'adhoc', 't-r').history || []);
  assert.ok(history.includes('no reason given'), 'history falls back to no reason given');

  assert.deepEqual(discardActionsFor(root, '   ', { reason: 'r' }), []);
});

test('applyDiscardActions skips unknown task ids and unknown action types without writing', () => {
  const root = makeFixture();
  writeRecord(root, 'adhoc', 't-u', { dependsOn: ['dep-k'], title: 'u' });
  const before = fs.readFileSync(path.join(root, 'queue', 'adhoc', 't-u.json'), 'utf8');
  assert.doesNotThrow(() =>
    applyDiscardActions(root, [
      { type: 'repoint', taskId: 'ghost', from: 'dep-k', to: 'x', reason: 'r' },
      { type: 'bogus', taskId: 't-u' },
      null,
    ]),
  );
  assert.equal(fs.readFileSync(path.join(root, 'queue', 'adhoc', 't-u.json'), 'utf8'), before);
});
