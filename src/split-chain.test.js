'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { becomeLastStep, cutsIntoChain, linkPiece, markSeparate, stepNote } = require('./split-chain.js');

const SENTENCE = 'every file the earlier steps added has a caller after this step';

function piece(rawText) {
  return { promptContext: { rawText: rawText, acceptanceCriteria: ['the step works'] }, acceptanceCriteria: ['the step works'] };
}

function request() {
  return {
    id: 'REQ-1', domain: 'd', source: 's', title: 'whole feature',
    promptContext: { rawText: 'whole feature', acceptanceCriteria: ['all of it'] },
    acceptanceCriteria: ['all of it'],
  };
}

test('last step rawText contains the caller sentence', () => {
  const task = request();
  becomeLastStep(task, piece('Do the second part.' + stepNote(2, 2) + '\nFiles: src/b.js'), ['STEP-1']);
  assert.ok(task.promptContext.rawText.includes(SENTENCE));
});

test('earlier step rawText does not contain the caller sentence', () => {
  const record = { id: 'STEP-1', promptContext: { rawText: 'Do the first part.\nFiles: src/a.js' } };
  linkPiece(record, { nested: false, branch: null, seq: 1, total: 2, step: 1, steps: 2, prevId: null });
  assert.ok(record.promptContext.rawText.includes('Step 1 of 2 of a chain'));
  assert.ok(!record.promptContext.rawText.includes(SENTENCE));
});

test('Files: stays the last line of the last step', () => {
  const task = request();
  becomeLastStep(task, piece('Do the second part.' + stepNote(2, 2) + '\nFiles: src/b.js'), ['STEP-1']);
  const lines = task.promptContext.rawText.split('\n');
  assert.match(lines[lines.length - 1], /^Files:/);
});

test('linkPiece sets dependsOn to the previous step', () => {
  const record = { id: 'STEP-2', promptContext: { rawText: 'Do the second part.' + stepNote(2, 2) + '\nFiles: src/b.js' } };
  linkPiece(record, { nested: false, branch: null, seq: 2, total: 2, step: 2, steps: 2, prevId: 'STEP-1' });
  assert.deepStrictEqual(record.dependsOn, ['STEP-1']);
});

test('linkPiece leaves dependsOn unset on the first step', () => {
  const record = { id: 'STEP-1', promptContext: { rawText: 'Do the first part.\nFiles: src/a.js' } };
  linkPiece(record, { nested: false, branch: null, seq: 1, total: 2, step: 1, steps: 2, prevId: null });
  assert.strictEqual(record.dependsOn, undefined);
});

test('linkPiece on a nested piece stacks it, returns false and leaves the text alone', () => {
  const text = 'Do the nested part.\nFiles: src/n.js';
  const record = { id: 'N-1', promptContext: { rawText: text } };
  const separate = linkPiece(record, { nested: true, branch: 'b1', seq: 1, total: 3, step: 1, steps: 3, prevId: null });
  assert.strictEqual(separate, false);
  assert.deepStrictEqual(record.stacked, { branch: 'b1', seq: 1, total: 3 });
  assert.strictEqual(record.promptContext.rawText, text);
});

test('linkPiece throws when a later step has no previous step', () => {
  const record = { id: 'STEP-2', promptContext: { rawText: 'Do the second part.' + stepNote(2, 2) + '\nFiles: src/b.js' } };
  assert.throws(
    () => linkPiece(record, { nested: false, branch: null, seq: 2, total: 2, step: 2, steps: 2, prevId: null }),
    /has no previous step/
  );
});

test('linkPiece keeps Files: as the last line of an earlier step', () => {
  const record = { id: 'STEP-1', promptContext: { rawText: 'Do the first part.\nFiles: src/a.js' } };
  linkPiece(record, { nested: false, branch: null, seq: 1, total: 2, step: 1, steps: 2, prevId: null });
  const lines = record.promptContext.rawText.split('\n');
  assert.strictEqual(lines[lines.length - 1], 'Files: src/a.js');
});

test('becomeLastStep drops fields that are not kept', () => {
  const task = request();
  task.executedVerification = { ok: true };
  task.reviewVerdict = 'approve';
  becomeLastStep(task, piece('Do the second part.' + stepNote(2, 2) + '\nFiles: src/b.js'), ['STEP-1']);
  assert.strictEqual(task.executedVerification, undefined);
  assert.strictEqual(task.reviewVerdict, undefined);
  assert.strictEqual(task.id, 'REQ-1');
});

test('becomeLastStep keeps the whole-feature criteria aside', () => {
  const task = request();
  becomeLastStep(task, piece('Do the second part.' + stepNote(2, 2) + '\nFiles: src/b.js'), ['STEP-1']);
  assert.deepStrictEqual(task.acceptanceCriteriaReplaced, ['all of it']);
  assert.deepStrictEqual(task.acceptanceCriteria, ['the step works']);
});

test('becomeLastStep sets dependsOn to the last sibling when the piece has none', () => {
  const task = request();
  becomeLastStep(task, piece('Do the second part.' + stepNote(2, 2) + '\nFiles: src/b.js'), ['STEP-1']);
  assert.deepStrictEqual(task.dependsOn, ['STEP-1']);
});

test('becomeLastStep strips the chain note when there is no sibling', () => {
  const task = request();
  becomeLastStep(task, piece('Do the second part.' + stepNote(2, 2) + '\nFiles: src/b.js'), []);
  assert.ok(!task.promptContext.rawText.includes('of a chain'));
  assert.strictEqual(task.dependsOn, undefined);
});

test('cutsIntoChain is true for a plain task', () => {
  assert.strictEqual(cutsIntoChain({ id: 'X' }), true);
});

test('cutsIntoChain is false for no task', () => {
  assert.strictEqual(cutsIntoChain(null), false);
});

test('cutsIntoChain is false for a stacked piece, a hub record or a file-decompose parent', () => {
  assert.strictEqual(cutsIntoChain({ id: 'X', stacked: { branch: 'b', seq: 1, total: 2 } }), false);
  assert.strictEqual(cutsIntoChain({ id: 'X', decomposeHub: true }), false);
  assert.strictEqual(cutsIntoChain({ id: 'X', mode: 'file' }), false);
});

test('markSeparate sets decomposeHub on the parent', () => {
  const parent = { id: 'P' };
  markSeparate(parent);
  assert.strictEqual(parent.decomposeHub, true);
});

test('markSeparate does nothing and does not throw without a parent', () => {
  assert.doesNotThrow(() => markSeparate(null));
});
