'use strict';

// Helper-level checks for linkPiece (throw on an unlinked Step N of M, N > 1) and becomeLastStep (dependsOn from the last sibling).

const test = require('node:test');
const assert = require('node:assert/strict');
const { becomeLastStep, cutsIntoChain, linkPiece, markSeparate, stepNote } = require('./split-chain.js');

const piece = (rawText, extra = {}) => ({ promptContext: { rawText, acceptanceCriteria: ['own'] }, acceptanceCriteria: ['own'], ...extra });
const record = (rawText) => ({ promptContext: { rawText } });

test('linkPiece throws for Step 2 of 3 with no previous step id', () => {
  assert.throws(
    () => linkPiece(record('Do it.' + stepNote(2, 3)), { nested: false, step: 2, steps: 3, prevId: null }),
    /step 2 of 3/i
  );
});

test('linkPiece accepts Step 1 of 3 with no previous step id', () => {
  assert.equal(linkPiece(record('Do it.'), { nested: false, step: 1, steps: 3, prevId: null }), true);
});

test('linkPiece links Step 2 of 3 to its previous step id', () => {
  const r = record('Do it.');
  linkPiece(r, { nested: false, step: 2, steps: 3, prevId: 'adhoc-a' });
  assert.deepEqual(r.dependsOn, ['adhoc-a']);
});

test('becomeLastStep depends on every sibling when the piece carries the note', () => {
  const task = { id: 'adhoc-req', promptContext: { rawText: 'Req.' }, dependsOn: ['old'] };
  becomeLastStep(task, piece('Do it.' + stepNote(3, 3)), ['adhoc-a', 'adhoc-b']);
  assert.deepEqual(task.dependsOn, ['adhoc-a', 'adhoc-b']);
});

test('becomeLastStep with no sibling leaves dependsOn unset and drops the note', () => {
  const task = { id: 'adhoc-req', promptContext: { rawText: 'Req.' } };
  becomeLastStep(task, piece('Do it.' + stepNote(2, 3)), []);
  assert.equal(task.dependsOn, undefined);
  assert.ok(!task.promptContext.rawText.includes('Step 2 of 3 of a chain'));
});

test('linkPiece leaves dependsOn unset for the first step', () => {
  const r = record('Do it.');
  linkPiece(r, { nested: false, step: 1, steps: 3, prevId: null });
  assert.equal(r.dependsOn, undefined);
});

test('linkPiece inserts the step note before the Files line', () => {
  const r = record('Do it.\nFiles: a.js');
  assert.equal(linkPiece(r, { nested: false, step: 2, steps: 3, prevId: 'adhoc-a' }), true);
  assert.equal(r.promptContext.rawText, 'Do it.' + stepNote(2, 3) + '\nFiles: a.js');
});

test('linkPiece in nested mode records the stack, keeps the text and returns false', () => {
  const r = record('Do it.');
  const out = linkPiece(r, { nested: true, branch: 'agent/x', seq: 2, total: 3, step: 2, steps: 3, prevId: 'adhoc-a' });
  assert.equal(out, false);
  assert.deepEqual(r.stacked, { branch: 'agent/x', seq: 2, total: 3 });
  assert.deepEqual(r.dependsOn, ['adhoc-a']);
  assert.equal(r.promptContext.rawText, 'Do it.');
});

test('stepNote states the step number, the total and the merge rule exactly', () => {
  assert.equal(stepNote(2, 3), '\n\nStep 2 of 3 of a chain. This step is merged into main on its own before the next one starts, so main must work with this step and the ones before it only: add the new thing first, move callers to it, remove the old thing last. An existing function keeps its arguments and behaviour until the step that changes its callers.');
  assert.ok(stepNote(1, 2).startsWith('\n\nStep 1 of 2 of a chain. '));
});

test('markSeparate marks the parent so it is not treated as a chain cut', () => {
  const parent = { id: 'adhoc-p' };
  assert.equal(cutsIntoChain(parent), true);
  markSeparate(parent);
  assert.equal(parent.decomposeHub, true);
  assert.equal(cutsIntoChain(parent), false);
});

test('cutsIntoChain is false for a stacked task', () => {
  assert.equal(cutsIntoChain({ stacked: { branch: 'b', seq: 1, total: 2 } }), false);
});

test('cutsIntoChain is false for a decomposeHub task', () => {
  assert.equal(cutsIntoChain({ decomposeHub: true }), false);
});

test('cutsIntoChain is false for a task with a mode', () => {
  assert.equal(cutsIntoChain({ mode: 'files' }), false);
});

test('cutsIntoChain is true for a plain task', () => {
  assert.equal(cutsIntoChain({ id: 'adhoc-plain' }), true);
});
