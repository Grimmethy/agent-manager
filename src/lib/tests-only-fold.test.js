'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const f = require('./tests-only-fold.js');

test('isTestFile: test files in the shapes this pipeline uses; code, docs and look-alikes are not', () => {
  for (const p of ['src/a.test.js', 'scripts/x.test.sh', 'python/dashboard/test_chat_card.py', 'tools/foo_test.py', 'web/src/App.spec.tsx', 'tests/unit/a.js', 'test/fixtures/x.json', 'src/__tests__/a.js', 'a.test.mjs']) assert.equal(f.isTestFile(p), true, p);
  for (const p of ['src/a.js', 'src/test-tmp-cleanup.js', 'src/latest.js', 'docs/testing.md', 'src/contest/a.js', 'python/dashboard/testing.py', '', null, 7]) assert.equal(f.isTestFile(p), false, String(p));
});

test('isTestsOnlyProposal by declared files: every file is a test file; one code file makes it a code piece whatever the title says', () => {
  assert.equal(f.isTestsOnlyProposal({ title: 'Lease behaviour', files: ['scripts/gpu-arbiter-cli.test.js'] }), true);
  assert.equal(f.isTestsOnlyProposal({ title: 'Add tests for the lease command', files: ['scripts/gpu-arbiter-cli.test.js', 'scripts/gpu-arbiter-cli.js'] }), false);
  assert.equal(f.isTestsOnlyProposal({ title: 'Add the lease command', files: ['scripts/gpu-arbiter-cli.js'] }), false);
  assert.equal(f.isTestsOnlyProposal({ title: 'Add tests for x', files: [] }), true);   // an empty list declares nothing: the title decides
  assert.equal(f.isTestsOnlyProposal({ title: 'Wire it', kind: 'tests' }), true);
  assert.equal(f.isTestsOnlyProposal({ title: 'Add tests for x', kind: 'code' }), false);
  assert.equal(f.isTestsOnlyProposal(null), false);
});

test('isTestsOnlyProposal by title: the real stalled first pieces are recognised; code pieces that mention tests are not', () => {
  const yes = ['Add launch plugin trigger pass test', 'Fix lease tests in gpu-arbiter-cli.test.js', 'Write tests for gpu arbiter cancellation handling', 'Add tests for signature collision handling',
    'Write draft test cases for arbiter cancellation counting'.replace('test cases', 'tests'), 'Add test for ledger fallback reasons', 'add tests', 'Update the unit tests to cover the new mode', 'Extend tests covering the retry path'];
  const no = ['Add tests-only piece validation to validatePlan', 'Add validation and tests for the plan', 'Implement the lease command with tests', 'Add test fixtures for tests-only piece validation',
    'Make runLease event-driven in gpu-arbiter-cli.js', 'Start plugin trigger pass from launch.sh', 'Test the new gate', 'Run the tests to confirm', 'Add a test-only switch to the worker', 'Add the retry path plus tests', ''];
  for (const t of yes) assert.equal(f.isTestsOnlyProposal({ title: t }), true, t);
  for (const t of no) assert.equal(f.isTestsOnlyProposal({ title: t }), false, t);
});

test('planTestsOnlyFolds: into the code piece before it; a tests piece planned first goes into the code piece after it; `after` wins when it names a code piece', () => {
  const code = (t) => ({ title: t }); const tests = (t, over = {}) => ({ title: t, ...over });
  assert.deepEqual([...f.planTestsOnlyFolds([code('Add the lease command'), tests('Add tests for the lease command')])], [[1, 0]]);
  assert.deepEqual([...f.planTestsOnlyFolds([tests('Add launch plugin trigger pass test'), code('Start plugin trigger pass from launch.sh')])], [[0, 1]]);   // HUB0981, 2026-11-29
  assert.deepEqual([...f.planTestsOnlyFolds([code('Make A'), code('Make B'), tests('Add tests for A', { after: 0 })])], [[2, 0]]);
  assert.deepEqual([...f.planTestsOnlyFolds([code('Make A'), code('Make B'), tests('Add tests for B')])], [[2, 1]]);
  assert.deepEqual([...f.planTestsOnlyFolds([code('Make A'), tests('Add tests for A'), tests('Add more tests for A'), code('Make B'), tests('Add tests for B')])], [[1, 0], [2, 0], [4, 3]]);
  assert.deepEqual([...f.planTestsOnlyFolds([code('Make A'), tests('Add tests for A', { after: 1 })])], [[1, 0]]);          // `after` pointing at itself is ignored
  assert.deepEqual([...f.planTestsOnlyFolds([tests('Add tests for A'), tests('Add tests for B', { after: 0 }), code('Make A')])], [[0, 2], [1, 2]]);   // `after` naming a tests piece is not a target
});

test('planTestsOnlyFolds: nothing folds when there is no code piece, and a skipped piece is never a target', () => {
  assert.deepEqual([...f.planTestsOnlyFolds([{ title: 'Add tests for A' }, { title: 'Add tests for B' }])], []);
  assert.deepEqual([...f.planTestsOnlyFolds([{ title: 'Make A' }])], []);
  const skip = (s) => /^Verify/.test(s.title);
  assert.deepEqual([...f.planTestsOnlyFolds([{ title: 'Make A' }, { title: 'Verify A works' }, { title: 'Add tests for A' }], skip)], [[2, 0]]);
  assert.deepEqual([...f.planTestsOnlyFolds([{ title: 'Verify A works' }, { title: 'Add tests for A' }], skip)], []);
  assert.deepEqual([...f.planTestsOnlyFolds(null)], []);
});

test('foldedText: the target keeps its text and gains each folded piece under a heading that says to write the tests in this piece', () => {
  const out = f.foldedText('Build the thing in src/a.js.', [{ title: 'Add tests for the thing', rawText: '  Test that it returns 1.  ' }, { title: 'Add more tests', rawText: 'Test the error.' }]);
  assert.match(out, /^Build the thing in src\/a\.js\.\n\nTESTS FOR THIS PIECE \(planned as a separate tests-only piece, "Add tests for the thing", and folded in here: write these tests in THIS piece, with the code they test\):\nTest that it returns 1\.\n\nTESTS FOR THIS PIECE \(.*"Add more tests".*\):\nTest the error\.$/s);
  assert.equal(f.foldedText('unchanged', undefined), 'unchanged');
  assert.equal(f.foldedText('unchanged', []), 'unchanged');
});

test('planTestsOnlyFolds: a tests piece folds to the one code piece that names its source file, before position', () => {
  const tests = (t, over = {}) => ({ title: t, ...over });
  const code = (t) => ({ title: t });
  // acceptance (1): tests planned first, each goes to the code piece that names its file
  assert.deepEqual([...f.planTestsOnlyFolds([tests('Add tests for b.js'), tests('Add tests for a.js'), code('Change a.js'), code('Change b.js')])], [[0, 3], [1, 2]]);
  // acceptance (2): an explicit after to a real code piece wins over the name match
  assert.deepEqual([...f.planTestsOnlyFolds([code('Change a.js'), code('Change b.js'), tests('Add tests for b.js', { after: 0 })])], [[2, 0]]);
  // acceptance (3): no name match, positional as before
  assert.deepEqual([...f.planTestsOnlyFolds([tests('Add tests for x'), code('Make A'), code('Make B')])], [[0, 1]]);
  // mutant 6a: two code pieces name a.js, so several matches and position decides (a first-match rule would pick 2)
  assert.deepEqual([...f.planTestsOnlyFolds([code('Change x.js'), tests('Add tests for a.js'), code('Change a.js'), code('Change a.js too')])], [[1, 0]]);
  // mutant 6b: a tests-only piece is never a name-match candidate (without that rule piece 0 folds to 1)
  assert.deepEqual([...f.planTestsOnlyFolds([tests('Add tests for thing', { rawText: 'Cover b.js' }), tests('Add tests for b.js'), code('Change a.js')])], [[0, 2], [1, 2]]);
  // mutant 6c: a skipped piece is never a name-match candidate (without that rule piece 0 folds to the skipped piece 1)
  const skip = (s) => /^Verify/.test(s.title);
  assert.deepEqual([...f.planTestsOnlyFolds([tests('Add tests for b.js'), code('Verify b.js works'), code('Change a.js')], skip)], [[0, 2]]);
});

test('filesWithFolded: a code piece gains the declared files of the tests pieces folded into it; with none to add, its own files come back unchanged', () => {
  const code = { title: 'Make A', files: ['src/a.js'] };
  // folded tests pieces add their declared files after the code piece's own
  assert.deepEqual(f.filesWithFolded(code, [{ files: ['src/a.test.js'] }]), ['src/a.js', 'src/a.test.js']);
  // no folded pieces: the same reference comes back, not a copy
  assert.strictEqual(f.filesWithFolded(code, []), code.files);
  assert.strictEqual(f.filesWithFolded(code, undefined), code.files);
  // extra files but no sub: undefined, and no throw
  assert.equal(f.filesWithFolded(undefined, [{ files: ['src/a.test.js'] }]), undefined);
  // extra files but sub.files is not an array: sub.files comes back untouched, not spread
  assert.strictEqual(f.filesWithFolded({ title: 'x', files: 'notalist' }, [{ files: ['src/a.test.js'] }]), 'notalist');
  // extra files but the code piece declares no files: undefined, as before
  assert.equal(f.filesWithFolded({ title: 'x' }, [{ files: ['src/a.test.js'] }]), undefined);
});
