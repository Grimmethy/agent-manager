'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { becomeLastStep, linkPiece, stepNote } = require('./split-chain.js');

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

test('caller sentence does not contain the chain note text', () => {
  assert.doesNotMatch(SENTENCE, /Step \d+ of \d+ of a chain/);
});
