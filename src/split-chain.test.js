'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { becomeLastStep, cutsIntoChain, linkPiece, markSeparate, noCallerYetLine, stepNote } = require('./split-chain.js');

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
  assert.ok(!record.promptContext.rawText.includes('of a chain'));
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

test('a three-piece split where only the second names an earlier step gives the third no chain note and no already-merged text', () => {
  const second = { id: 'STEP-2', promptContext: { rawText: 'Move callers.\nFiles: src/b.js' } };
  const third = { id: 'STEP-3', promptContext: { rawText: 'Remove the old thing.\nFiles: src/c.js' } };
  linkPiece(second, { nested: false, branch: null, seq: 2, total: 3, step: 2, steps: 3, prevId: 'STEP-1' });
  linkPiece(third, { nested: false, branch: null, seq: 3, total: 3, step: 3, steps: 3, prevId: null });
  const task = request();
  becomeLastStep(task, third, ['STEP-1', 'STEP-2']);
  assert.doesNotMatch(task.promptContext.rawText, /of a chain/);
  assert.doesNotMatch(task.promptContext.rawText, /already merged/);
});

test('a piece with a prevId keeps its dependsOn and its chain note', () => {
  const record = { id: 'STEP-2', promptContext: { rawText: 'Move callers.\nFiles: src/b.js' } };
  linkPiece(record, { nested: false, branch: null, seq: 2, total: 3, step: 2, steps: 3, prevId: 'STEP-1' });
  assert.deepStrictEqual(record.dependsOn, ['STEP-1']);
  assert.match(record.promptContext.rawText, /Step 2 of 3 of a chain/);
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

test('becomeLastStep says the earlier steps are merged only when the piece depends on one', () => {
  const withDep = { promptContext: { rawText: 'Remove the old thing.\nFiles: src/c.js', acceptanceCriteria: ['the step works'] }, acceptanceCriteria: ['the step works'], dependsOn: ['STEP-2'] };
  const t1 = request();
  becomeLastStep(t1, withDep, ['STEP-1', 'STEP-2']);
  assert.match(t1.promptContext.rawText, /already merged/);
  assert.deepStrictEqual(t1.dependsOn, ['STEP-1', 'STEP-2']);
  const noDep = { promptContext: { rawText: 'Remove the old thing.\nFiles: src/c.js', acceptanceCriteria: ['the step works'] }, acceptanceCriteria: ['the step works'] };
  const t2 = request();
  becomeLastStep(t2, noDep, ['STEP-1', 'STEP-2']);
  assert.doesNotMatch(t2.promptContext.rawText, /already merged/);
});

test('becomeLastStep waits for every sibling, though its own plan names only the first', () => {
  const task = request();
  becomeLastStep(task, { promptContext: { rawText: 'Use both.' }, dependsOn: ['STEP-1'] }, ['STEP-1', 'STEP-2', 'STEP-3']);
  assert.deepStrictEqual(task.dependsOn, ['STEP-1', 'STEP-2', 'STEP-3']);
});

test('becomeLastStep names every sibling but waits only for the ones the caller gives', () => {
  const task = request();
  becomeLastStep(task, { promptContext: { rawText: 'Use it.' } }, ['STEP-1', 'NOTE-2'], ['STEP-1']);
  assert.deepStrictEqual(task.dependsOn, ['STEP-1']);
  assert.match(task.promptContext.rawText, /STEP-1, NOTE-2/);
});

test('becomeLastStep uses the plain whole-request wording when the piece has no dependsOn', () => {
  const task = request();
  becomeLastStep(task, { promptContext: { rawText: 'Use it.\nFiles: src/c.js', acceptanceCriteria: ['the step works'] }, acceptanceCriteria: ['the step works'] }, ['STEP-1']);
  assert.match(task.promptContext.rawText, /The whole request this chain delivers, for context only\./);
  assert.doesNotMatch(task.promptContext.rawText, /already merged/);
});

test('markSeparate does nothing and does not throw without a parent', () => {
  assert.doesNotThrow(() => markSeparate(null));
});

test('markSeparate marks the parent and leaves its other fields alone', () => {
  const parent = { id: 'P', title: 'keep me' };
  markSeparate(parent);
  assert.strictEqual(parent.decomposeHub, true);
  assert.strictEqual(parent.title, 'keep me');
});

test('markSeparate is safe on undefined and stays true when called twice', () => {
  assert.doesNotThrow(() => markSeparate(undefined));
  const parent = { id: 'P' };
  markSeparate(parent);
  markSeparate(parent);
  assert.strictEqual(parent.decomposeHub, true);
});

test('cutsIntoChain is false for undefined', () => {
  assert.strictEqual(cutsIntoChain(undefined), false);
});

test('cutsIntoChain is false for a stacked piece on its own', () => {
  assert.strictEqual(cutsIntoChain({ id: 'X', stacked: { branch: 'b', seq: 1, total: 2 } }), false);
});

test('cutsIntoChain is false for a hub record on its own', () => {
  assert.strictEqual(cutsIntoChain({ id: 'X', decomposeHub: true }), false);
});

test('cutsIntoChain is false for a file-decompose parent on its own', () => {
  assert.strictEqual(cutsIntoChain({ id: 'X', mode: 'file' }), false);
});

test('becomeLastStep drops a draft field that is not kept', () => {
  const task = request();
  task.draft = { text: 'an earlier draft' };
  becomeLastStep(task, piece('Do the second part.' + stepNote(2, 2) + '\nFiles: src/b.js'), ['STEP-1']);
  assert.strictEqual(task.draft, undefined);
});

test('becomeLastStep keeps the history of the request', () => {
  const task = request();
  task.history = [{ kind: 'advisory', text: 'earlier' }];
  becomeLastStep(task, piece('Do the second part.' + stepNote(2, 2) + '\nFiles: src/b.js'), ['STEP-1']);
  assert.deepStrictEqual(task.history, [{ kind: 'advisory', text: 'earlier' }]);
});

test('stepNote puts the step before the total', () => {
  const note = stepNote(2, 3);
  assert.ok(note.includes('Step 2 of 3 of a chain'));
  assert.ok(!note.includes('Step 3 of 2'));
});

test('a three-piece chain: the third step depends on exactly the second', () => {
  const record = { id: 'STEP-3', promptContext: { rawText: 'Remove the old thing.\nFiles: src/c.js' } };
  linkPiece(record, { nested: false, branch: null, seq: 3, total: 3, step: 3, steps: 3, prevId: 'STEP-2' });
  assert.deepStrictEqual(record.dependsOn, ['STEP-2']);
});

test('linkPiece on a non-nested piece returns true', () => {
  const record = { id: 'STEP-2', promptContext: { rawText: 'Do the second part.' + stepNote(2, 2) + '\nFiles: src/b.js' } };
  assert.strictEqual(linkPiece(record, { nested: false, branch: null, seq: 2, total: 2, step: 2, steps: 2, prevId: 'STEP-1' }), true);
});

test('the first-step note is not a chain step note', () => {
  const record = { id: 'STEP-1', promptContext: { rawText: 'Do the first part.\nFiles: src/a.js' } };
  linkPiece(record, { nested: false, branch: null, seq: 1, total: 3, step: 1, steps: 3, prevId: null });
  assert.ok(record.promptContext.rawText.includes('first step in a chain of 3'));
  assert.doesNotMatch(record.promptContext.rawText, /Step \d+ of \d+ of a chain/);
  assert.match(record.promptContext.rawText, /Files: src\/a\.js$/);
});

test('noCallerYetLine returns null when a declared file already exists', () => {
  const line = noCallerYetLine({ step: 1, steps: 2, files: ['src/new.js'], later: [{ text: 'Use src/new.js here.', files: ['src/caller.js'] }], exists: () => true });
  assert.strictEqual(line, null);
});

test('noCallerYetLine names the later step that uses a new file', () => {
  const line = noCallerYetLine({ step: 1, steps: 2, files: ['src/new.js'], later: [{ text: 'Use src/new.js here.', files: ['src/caller.js'] }], exists: () => false });
  assert.match(line, /Step 2 of 2 names src\/new\.js/);
});

test('noCallerYetLine ignores a later sentence that negates the file', () => {
  const line = noCallerYetLine({ step: 1, steps: 2, files: ['src/new.js'], later: [{ text: 'Do not touch src/new.js.', files: ['src/caller.js'] }], exists: () => false });
  assert.strictEqual(line, null);
});

test('noCallerYetLine is null when the step declares only a test file', () => {
  assert.strictEqual(noCallerYetLine({ step: 1, steps: 2, files: ['src/x.test.js'], later: [{ text: 'Use src/x.test.js.', files: ['src/caller.js'] }], exists: () => false }), null);
});
