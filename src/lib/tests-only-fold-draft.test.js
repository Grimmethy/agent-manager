'use strict';
// Run: node --test src/lib/tests-only-fold-draft.test.js
// In-process fixtures only: no network, no model, no file I/O.

const test = require('node:test');
const assert = require('node:assert/strict');
const { foldDraftSplit, isVerificationOnlyPiece } = require('./tests-only-fold.js');

const CODE = (title, extra = {}) => ({ title, rawText: `Implement: ${title}.`, ...extra });
const TESTS = (title, extra = {}) => ({ title, rawText: 'Write unit tests for it in its test file.', ...extra });

test('two proposals (one code piece plus its tests) fold to one piece, and the input is not mutated', () => {
  const subs = [CODE('Create the grill round module'), TESTS('Add tests for the grill round module')];
  const snapshot = JSON.parse(JSON.stringify(subs));
  const out = foldDraftSplit(subs);
  assert.equal(out.pieces.length, 1);
  assert.equal(out.dropped, 1);
  assert.match(out.pieces[0].rawText, /TESTS FOR THIS PIECE/);
  assert.deepEqual(subs, snapshot, 'the caller\'s array and objects are untouched');
});

test('two code pieces plus one tests-only piece: two pieces, the tests folded into the first', () => {
  const subs = [
    CODE('Create the grill round module'),
    CODE('Create the scoring module'),
    TESTS('Add tests for the grill round module', { after: 0 }),
  ];
  const out = foldDraftSplit(subs);
  assert.equal(out.pieces.length, 2);
  assert.equal(out.dropped, 1);
  assert.match(out.pieces[0].rawText, /TESTS FOR THIS PIECE/);
  assert.doesNotMatch(out.pieces[1].rawText, /TESTS FOR THIS PIECE/);
});

test('no tests-only piece: the input comes back unchanged', () => {
  const subs = [CODE('Create the grill round module'), CODE('Wire the scoring module')];
  const out = foldDraftSplit(subs);
  assert.equal(out.pieces, subs);
  assert.equal(out.dropped, 0);
  assert.deepEqual(out.pieces, subs);
});

test('idempotence: folding the result again changes nothing', () => {
  const fixtures = [
    [CODE('Create the grill round module'), TESTS('Add tests for the grill round module')],
    [CODE('Create the grill round module'), CODE('Create the scoring module'), TESTS('Add tests for the grill round module', { after: 0 })],
  ];
  for (const subs of fixtures) {
    const once = foldDraftSplit(subs).pieces;
    assert.deepEqual(foldDraftSplit(once).pieces, once);
  }
});

test('after links are remapped past the dropped piece', () => {
  const subs = [
    TESTS('Add tests for the alpha module'),
    CODE('Create the alpha module'),
    CODE('Wire the beta module', { after: 1 }),
  ];
  const out = foldDraftSplit(subs);
  assert.equal(out.pieces.length, 2);
  assert.equal(out.pieces[1].after, 0);
});

test('isVerificationOnlyPiece flags a verification lead-in with no code-change verb, and nothing else', () => {
  assert.equal(isVerificationOnlyPiece({ title: 'Run the reconcile test module to confirm' }), true);
  assert.equal(isVerificationOnlyPiece({ title: 'Add verification comment to task-log-reconcile test' }), false);
  assert.equal(isVerificationOnlyPiece({}), false);
});

test('verification-only pieces are skipped (not folded): a split of only verification pieces stays unchanged', () => {
  const subs = [
    { title: 'Run the reconcile test module to confirm', rawText: 'Verify the fix works.' },
    { title: 'Check the lint passes', rawText: 'Make sure no lint errors.' },
  ];
  const out = foldDraftSplit(subs, isVerificationOnlyPiece);
  assert.equal(out.pieces.length, 2);
  assert.equal(out.dropped, 0);
  assert.deepEqual(out.pieces, subs);
});

test('verification-only pieces stay as-is when mixed with code: tests fold into code, verification is untouched', () => {
  const subs = [
    CODE('Create the grill round module'),
    TESTS('Add tests for the grill round module'),
    { title: 'Run the reconcile test module to confirm', rawText: 'Verify the fix works.' },
  ];
  const out = foldDraftSplit(subs, isVerificationOnlyPiece);
  assert.equal(out.pieces.length, 2);
  assert.equal(out.dropped, 1);
  assert.equal(out.pieces[0].title, 'Create the grill round module');
  assert.match(out.pieces[0].rawText, /TESTS FOR THIS PIECE/);
  assert.equal(out.pieces[1].title, 'Run the reconcile test module to confirm');
  assert.doesNotMatch(out.pieces[1].rawText, /TESTS FOR THIS PIECE/);
});

test('the skip predicate is actually used: inverting it changes the fold behavior', () => {
  const subs = [
    CODE('Create the grill round module'),
    TESTS('Add tests for the grill round module'),
  ];
  // With the real skip predicate (verification-only skipped), tests fold into code
  const real = foldDraftSplit(subs, isVerificationOnlyPiece);
  assert.equal(real.pieces.length, 1);
  assert.equal(real.dropped, 1);
  
  // With an inverted skip (always skip everything), nothing is code, so tests don't fold
  const inverted = foldDraftSplit(subs, () => true);
  assert.equal(inverted.pieces.length, 2);
  assert.equal(inverted.dropped, 0);
});
