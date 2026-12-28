'use strict';

// Helper-level checks for linkPiece (throw on an unlinked Step N of M, N > 1) and becomeLastStep (dependsOn from the last sibling).

const test = require('node:test');
const assert = require('node:assert/strict');
const { becomeLastStep, linkPiece, stepNote } = require('./split-chain.js');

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
