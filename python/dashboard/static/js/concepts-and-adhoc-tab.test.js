'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { renderConceptCard, renderAdhocTasksTable } = require('./concepts-and-adhoc-tab.js');

const LIFECYCLE_CONCEPT_ID = 'concept-adhoc-task-lifecycle-64935e';
const GHOST_CONCEPT_ID = 'concept-ghost-in-the-machine-0dbeea';

function makeDeps(overrides = {}) {
  const calls = [];
  const openTaskAnywhere = (...args) => {
    calls.push(args);
  };
  return {
    escapeHtml: (s) => String(s == null ? '' : s),
    escapeHtmlBright: (s) => String(s == null ? '' : s),
    escapeAttr: (s) => String(s == null ? '' : s),
    renderReportMarkdown: (s) => String(s == null ? '' : s),
    adhocStateBadgeClass: (state) => `badge-${state}`,
    adhocStateLabel: (state) => state,
    openTaskAnywhere,
    openTaskAnywhereCalls: calls,
    CONCEPT_STABLE_STATUSES: new Set(['shelved', 'shipped']),
    ...overrides,
  };
}

function baseConcept(id, overrides = {}) {
  return {
    id,
    name: 'Some Concept',
    description: 'a description',
    status: 'open',
    researchForkCount: 0,
    builtFromScratchCount: 0,
    adaptedFromResourceCount: 0,
    linkedTaskCount: 0,
    ...overrides,
  };
}

function fakeMain() {
  return {
    innerHTML: '',
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
}

test('renderConceptCard: the Adhoc Task Lifecycle concept renders the real flow-chart panel', () => {
  const deps = makeDeps();
  const html = renderConceptCard(baseConcept(LIFECYCLE_CONCEPT_ID, { name: 'Adhoc Task Lifecycle' }), deps);
  // A handful of the real stage labels and the real function/field names each box cites --
  // proves this is the actual lifecycle content, not just any non-empty panel.
  assert.match(html, /pending \/ adhoc/);
  assert.match(html, /queueAdhocTask/);
  assert.match(html, /drafting \/ orient/);
  assert.match(html, /runOrientPass/);
  assert.match(html, /orientNotes/);
  assert.match(html, /reviewTask/);
  assert.match(html, /applyTask/);
  assert.match(html, /done \/ blocked/);
});

test('renderConceptCard: every OTHER concept id -- including the pre-existing ghost-in-the-machine one -- renders WITHOUT the lifecycle panel', () => {
  const deps = makeDeps();
  const ghostHtml = renderConceptCard(baseConcept(GHOST_CONCEPT_ID, { name: 'Ghost in the Machine' }), deps);
  assert.doesNotMatch(ghostHtml, /pending \/ adhoc/);
  assert.doesNotMatch(ghostHtml, /queueAdhocTask/);
  // The ghost panel itself must still render, unaffected by this change.
  assert.match(ghostHtml, /ghost-telemetry/);

  const otherHtml = renderConceptCard(baseConcept('concept-some-other-thing-abc123', { name: 'Something Else' }), deps);
  assert.doesNotMatch(otherHtml, /pending \/ adhoc/);
  assert.doesNotMatch(otherHtml, /ghost-telemetry/);
});

test('renderConceptCard: an ordinary concept (no special id) still renders its normal card content unaffected', () => {
  const deps = makeDeps();
  const html = renderConceptCard(baseConcept('concept-normal-thing-abc123', {
    name: 'A Normal Concept',
    description: 'ordinary description text',
  }), deps);
  assert.match(html, /A Normal Concept/);
  assert.match(html, /ordinary description text/);
  assert.match(html, /data-view-timeline/);
});

test('renderConceptCard: renders researched chip when researchForkCount > 0', () => {
  const deps = makeDeps();
  const html = renderConceptCard(baseConcept('concept-researched-123', {
    name: 'Researched Concept',
    researchForkCount: 3,
    lastResearchedAt: '2026-01-01T00:00:00Z',
  }), deps);
  assert.match(html, /🔬 researched 3×/);
  assert.match(html, /Last researched/);
});

test('renderConceptCard: renders (unverified) chip when builtFromScratchCount or adaptedFromResourceCount > 0', () => {
  const deps = makeDeps();
  const html = renderConceptCard(baseConcept('concept-build-123', {
    name: 'Built Concept',
    builtFromScratchCount: 2,
    adaptedFromResourceCount: 1,
  }), deps);
  assert.match(html, /🔨 2 scratch \/ 🔗 1 adapted \(unverified\)/);
  assert.match(html, /chip-warn/);
});

test('renderConceptCard: ok badge for stable status, idle badge for open status', () => {
  const deps = makeDeps();
  const okHtml = renderConceptCard(baseConcept('concept-stable-123', { status: 'shipped' }), deps);
  assert.match(okHtml, /<span class="badge ok">shipped<\/span>/);

  const idleHtml = renderConceptCard(baseConcept('concept-open-123', { status: 'open' }), deps);
  assert.match(idleHtml, /<span class="badge idle">open<\/span>/);
});

test('renderConceptCard: rendering succeeds even though global.escapeHtml is undefined', () => {
  // Assert that the code path does not fall back to global.escapeHtml
  assert.strictEqual(typeof global.escapeHtml, 'undefined');
  const deps = makeDeps();
  // Should not throw -- the deps object provides everything needed.
  const html = renderConceptCard(baseConcept('concept-test-123', { name: 'Test' }), deps);
  assert.ok(html.includes('Test'));
});

test('renderAdhocTasksTable: empty list renders footer with "Showing 0 adhoc tasks."', () => {
  const main = fakeMain();
  const deps = makeDeps();
  renderAdhocTasksTable(main, [], deps);
  assert.match(main.innerHTML, /Showing 0 adhoc tasks/);
});

test('renderAdhocTasksTable: dependsOn shows (merged) versus (not yet merged)', () => {
  const main = fakeMain();
  const deps = makeDeps();
  const tasks = [{
    id: 'task-1',
    title: 'Task 1',
    state: 'pending',
    createdAt: '2026-01-01T00:00:00Z',
    dependsOn: [
      { id: 'dep-1', satisfied: true },
      { id: 'dep-2', satisfied: false },
    ],
  }];
  renderAdhocTasksTable(main, tasks, deps);
  assert.match(main.innerHTML, /dep-1 \(merged\)/);
  assert.match(main.innerHTML, /dep-2 \(not yet merged\)/);
});

test('renderAdhocTasksTable: awaiting-confirm task gets adhoc-awaiting-confirm-row class and "-- needs your review"', () => {
  const main = fakeMain();
  const deps = makeDeps();
  const tasks = [{
    id: 'task-awaiting',
    title: 'Awaiting Task',
    state: 'awaiting-confirm',
    createdAt: '2026-01-01T00:00:00Z',
  }];
  renderAdhocTasksTable(main, tasks, deps);
  assert.match(main.innerHTML, /adhoc-awaiting-confirm-row/);
  assert.match(main.innerHTML, /needs your review/);
});

test('renderAdhocTasksTable: row click calls deps.openTaskAnywhere with the row\'s data-id', () => {
  const rows = [
    { dataset: { id: 'task-1' }, onclick: null },
    { dataset: { id: 'task-2' }, onclick: null },
  ];
  const main = {
    innerHTML: '',
    querySelector() { return null; },
    querySelectorAll(selector) {
      if (selector === 'tr.clickable') {
        return rows;
      }
      return [];
    },
  };
  const deps = makeDeps();
  const tasks = [
    { id: 'task-1', title: 'Task 1', state: 'pending', createdAt: '2026-01-01T00:00:00Z' },
    { id: 'task-2', title: 'Task 2', state: 'pending', createdAt: '2026-01-01T00:00:00Z' },
  ];
  renderAdhocTasksTable(main, tasks, deps);
  // Trigger the click handlers
  rows[0].onclick();
  rows[1].onclick();
  assert.deepStrictEqual(deps.openTaskAnywhereCalls, [['task-1'], ['task-2']]);
});
