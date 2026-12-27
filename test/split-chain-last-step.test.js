'use strict';

// Guards the last step of a chain: the request's whole-feature criteria stay on the record only as acceptanceCriteriaReplaced, the step's
// text names its siblings instead of repeating the request, and the split coverage read from the record names nothing about
// cletus_handler_page.py. Fixtures only: no network, no model call.

const test = require('node:test');
const assert = require('node:assert/strict');

const { becomeLastStep } = require('../src/split-chain.js');
const { splitCoverage, coverageReportLines, parentCriteria, uncoveredBlockReason } = require('../src/split-covers.js');

const OLD_CRITERIA = [
  'The Cletus chat page cletus_handler_page.py renders the handler list.',
  'The route for the Cletus handler page is registered.',
  'The Cletus handler page script loads without errors.',
  'Opening the Cletus chat shows the handler page.',
  'The Cletus handler page links to the chat.',
  'The Cletus handler page has a test.',
];

const OWN_CRITERIA = ['src/widget.js exports the widget renderer.'];

const FULL_REQUEST = 'Build the whole Cletus feature: cletus_handler_page.py, its route, its script, the professions entry and the chat hook. '
  + 'Do NOT split it. Five parts to build, all in one task, each covered by the acceptance lines above.';

const SIBLINGS = ['sib-1', 'sib-2', 'sib-3', 'sib-4'];

function fixtureTask() {
  return {
    id: 'adhoc-cletus-chain',
    domain: 'adhoc',
    source: 'adhoc',
    title: 'Cletus handler chat',
    createdAt: '2026-12-24T00:00:00.000Z',
    history: [],
    promptContext: { rawText: FULL_REQUEST, acceptanceCriteria: OLD_CRITERIA.slice() },
    acceptanceCriteria: OLD_CRITERIA.slice(),
    planResponse: 'CRITERIA:\n' + OLD_CRITERIA.map((c, i) => `${i + 1}. ${c}`).join('\n') + '\n\nUNITS: cletus_handler_page.py',
    lastGoodPlan: 'plan text naming cletus_handler_page.py',
    subTaskProposals: [{ title: 'a', covers: [1] }, { title: 'b', covers: [2] }],
    adhocResolution: 'decompose',
    decomposeHub: undefined,
  };
}

function fixturePiece() {
  return {
    id: 'piece-5',
    domain: 'adhoc',
    promptContext: {
      rawText: 'Add the widget renderer in src/widget.js.\n\nStep 5 of 5 of a chain. This step is merged into main on its own before the next one starts, so main must work with this step and the ones before it only: add the new thing first, move callers to it, remove the old thing last.\nFiles: src/widget.js',
      acceptanceCriteria: OWN_CRITERIA.slice(),
    },
    acceptanceCriteria: OWN_CRITERIA.slice(),
    dependsOn: ['sib-4'],
  };
}

function cutToLastStep() {
  const task = fixtureTask();
  becomeLastStep(task, fixturePiece(), SIBLINGS);
  return task;
}

test('last step keeps old criteria only under acceptanceCriteriaReplaced and drops the plan', () => {
  const task = cutToLastStep();
  assert.deepEqual(task.acceptanceCriteriaReplaced, OLD_CRITERIA);
  assert.deepEqual(task.acceptanceCriteria, OWN_CRITERIA);
  assert.deepEqual(task.promptContext.acceptanceCriteria, OWN_CRITERIA);
  assert.equal(task.planResponse, undefined);
  assert.equal(task.lastGoodPlan, undefined);
  assert.equal(task.subTaskProposals, undefined);
});

test('last step text names the sibling ids and not the full request', () => {
  const task = cutToLastStep();
  const text = task.promptContext.rawText;
  for (const id of SIBLINGS) assert.ok(text.includes(id), `names ${id}`);
  assert.ok(text.includes('Out of scope for this step'), 'names siblings as out of scope');
  assert.ok(!text.includes(FULL_REQUEST), 'does not repeat the full request');
  assert.ok(!text.includes('Do NOT split it'), 'does not repeat the whole request text');
});

test('split coverage read from the last step record names nothing about cletus_handler_page.py', () => {
  const task = cutToLastStep();
  assert.equal(splitCoverage(task), null);
  const report = coverageReportLines(task, false);
  assert.deepEqual(report, []);
  assert.ok(!JSON.stringify(report).includes('cletus_handler_page.py'));
  assert.equal(uncoveredBlockReason(task), null);
});

test('reviewer and plan-gap check read only the record criteria', () => {
  const task = cutToLastStep();
  assert.deepEqual(parentCriteria(task), OWN_CRITERIA);
  assert.ok(!parentCriteria(task).some((c) => c.includes('cletus_handler_page.py')));
});
