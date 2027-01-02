'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sweepChainLinks } = require('./sweep-chain-links.js');

// Stub store: in-memory records, update() merges the patch like queue-owner.update. No file or queue access.
function makeStore(records) {
  const byId = new Map(records.map((r) => [r.id, JSON.parse(JSON.stringify(r))]));
  return {
    byId,
    listWaiting: () => [...byId.values()],
    update(id, patch) {
      const rec = byId.get(id);
      if (!rec) return { updated: false, reason: 'gone' };
      Object.assign(rec, patch);
      return { updated: true, record: rec };
    },
  };
}

function step(id, n, total, parent) {
  return {
    id,
    title: `task ${id}`,
    history: [{ stage: 'queued', at: '2026-12-01T00:00:00.000Z' }],
    promptContext: {
      rawText: `Do part ${n}.\n\nStep ${n} of ${total} of a chain. This step is merged into main on its own.`,
      decomposedFrom: parent,
    },
  };
}

test('step 3 of 3 with no dependsOn is linked to the step-2 sibling with a history entry', () => {
  const store = makeStore([
    step('adhoc-a-1', 1, 3, 'parent-1'),
    step('adhoc-b-2', 2, 3, 'parent-1'),
    step('adhoc-c-3', 3, 3, 'parent-1'),
  ]);
  store.byId.get('adhoc-b-2').dependsOn = ['adhoc-a-1']; // step 2 already linked, so only step 3 is under test
  const logged = [];
  const changes = sweepChainLinks(store, (type, entry) => logged.push({ type, entry }));

  const rec = store.byId.get('adhoc-c-3');
  assert.deepEqual(rec.dependsOn, ['adhoc-b-2']);
  const last = rec.history[rec.history.length - 1];
  assert.equal(last.stage, 'chain-link');
  assert.match(last.detail, /adhoc-b-2/);
  assert.match(last.detail, /was none/);
  assert.deepEqual(changes, [{ id: 'adhoc-c-3', dependsOn: ['adhoc-b-2'], sibling: 'adhoc-b-2' }]);
  assert.equal(logged.length, 0, 'a linked step 3 with a found sibling logs nothing');
});

test('a step whose sibling cannot be found is left unchanged and logs', () => {
  const orphan = step('adhoc-x-3', 3, 3, 'parent-9');
  const store = makeStore([orphan]);
  const before = JSON.stringify(store.byId.get('adhoc-x-3'));
  const logged = [];
  const changes = sweepChainLinks(store, (type, entry) => logged.push({ type, entry }));

  assert.equal(JSON.stringify(store.byId.get('adhoc-x-3')), before);
  assert.deepEqual(changes, []);
  assert.equal(logged.length, 1);
  assert.equal(logged[0].type, 'chain-link-not-found');
  assert.equal(logged[0].entry.id, 'adhoc-x-3');
});

test('a last step with no decomposedFrom is linked to the step before it, found by its own id', () => {
  const store = makeStore([
    step('adhoc-a-1', 1, 3, 'adhoc-c-3'),
    step('adhoc-b-2', 2, 3, 'adhoc-c-3'),
    step('adhoc-c-3', 3, 3, undefined),
  ]);
  sweepChainLinks(store, () => {});
  assert.deepEqual(store.byId.get('adhoc-b-2').dependsOn, ['adhoc-a-1']);
  assert.deepEqual(store.byId.get('adhoc-c-3').dependsOn, ['adhoc-b-2']);
});

test('a last step with no decomposedFrom and no matching sibling is left unchanged', () => {
  const store = makeStore([
    step('adhoc-a-1', 1, 3, 'other-parent'),
    step('adhoc-c-3', 3, 3, undefined),
  ]);
  const before = JSON.stringify(store.byId.get('adhoc-c-3'));
  const logged = [];
  const changes = sweepChainLinks(store, (type) => logged.push(type));
  assert.equal(JSON.stringify(store.byId.get('adhoc-c-3')), before);
  assert.deepEqual(changes, []);
  assert.ok(logged.includes('chain-link-not-found'));
});

test('ambiguous siblings count as not found and leave the record unchanged', () => {
  const store = makeStore([
    step('adhoc-b1-2', 2, 3, 'parent-2'),
    step('adhoc-b2-2', 2, 3, 'parent-2'),
    step('adhoc-c-3', 3, 3, 'parent-2'),
  ]);
  const logged = [];
  const changes = sweepChainLinks(store, (type) => logged.push(type));
  assert.equal(store.byId.get('adhoc-c-3').dependsOn, undefined);
  assert.deepEqual(changes, []);
  assert.ok(logged.includes('chain-link-not-found'));
});

test('a last step with empty string decomposedFrom falls back to its own id', () => {
  const store = makeStore([
    step('adhoc-a-1', 1, 3, 'adhoc-c-3'),
    step('adhoc-b-2', 2, 3, 'adhoc-c-3'),
    {
      id: 'adhoc-c-3',
      title: 'task adhoc-c-3',
      history: [{ stage: 'queued', at: '2026-12-01T00:00:00.000Z' }],
      promptContext: {
        rawText: 'Do part 3.\n\nStep 3 of 3 of a chain. This step is merged into main on its own.',
        decomposedFrom: '',
      },
    },
  ]);
  store.byId.get('adhoc-b-2').dependsOn = ['adhoc-a-1'];
  sweepChainLinks(store, () => {});
  assert.deepEqual(store.byId.get('adhoc-c-3').dependsOn, ['adhoc-b-2']);
});

test('a last step with number decomposedFrom falls back to its own id', () => {
  const store = makeStore([
    step('adhoc-a-1', 1, 3, 'adhoc-c-3'),
    step('adhoc-b-2', 2, 3, 'adhoc-c-3'),
    {
      id: 'adhoc-c-3',
      title: 'task adhoc-c-3',
      history: [{ stage: 'queued', at: '2026-12-01T00:00:00.000Z' }],
      promptContext: {
        rawText: 'Do part 3.\n\nStep 3 of 3 of a chain. This step is merged into main on its own.',
        decomposedFrom: 42,
      },
    },
  ]);
  store.byId.get('adhoc-b-2').dependsOn = ['adhoc-a-1'];
  sweepChainLinks(store, () => {});
  assert.deepEqual(store.byId.get('adhoc-c-3').dependsOn, ['adhoc-b-2']);
});
