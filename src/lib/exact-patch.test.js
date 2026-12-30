const test = require('node:test');
const assert = require('node:assert');
const { findExactPatch, exactPatchCriteria } = require('./exact-patch.js');
const { detectNoSplitDirective } = require('./no-split-directive.js');
const { resolveAcceptanceCriteria } = require('../acceptance-criteria.js');

const F = '```';
const TEXT = ['Fix it.', F + 'diff', 'diff --git a/src/a.js b/src/a.js', '+x', 'diff --git a/src/a.test.js b/src/a.test.js', '+y', F].join('\n');
const PLAN = 'CRITERIA:\n- a history event names the record id\n';

test('a diff fence with a git header is an exact patch', () => {
  assert.deepStrictEqual(findExactPatch(TEXT), { line: 3, files: ['src/a.js', 'src/a.test.js'] });
});

test('a header outside a diff fence, or a fence with no header, is not', () => {
  assert.strictEqual(findExactPatch('diff --git a/x b/x\n'), null);
  assert.strictEqual(findExactPatch(F + 'diff\n-old\n+new\n' + F), null);
  assert.strictEqual(findExactPatch(F + 'diff\n-old\n' + F + '\ndiff --git a/x b/x'), null);
  assert.strictEqual(findExactPatch(undefined), null);
});

test('an exact patch is never split, with no phrase in the text', () => {
  assert.deepStrictEqual(detectNoSplitDirective(TEXT), { forbidden: true, line: 3 });
  assert.strictEqual(detectNoSplitDirective('Fix it.').forbidden, false);
});

test('an exact patch with no lines of its own gets none from the plan', () => {
  const out = resolveAcceptanceCriteria({ promptContext: { rawText: TEXT }, planResponse: PLAN });
  assert.strictEqual(out.source, 'exact-patch');
  assert.deepStrictEqual(out.criteria, exactPatchCriteria(findExactPatch(TEXT)));
  assert.ok(out.criteria.includes('`node --test src/a.test.js` passes.'));
  assert.ok(!out.criteria.join(' ').includes('history event'));
});

test('lines the task carries still count', () => {
  const out = resolveAcceptanceCriteria({ promptContext: { rawText: TEXT, acceptanceCriteria: ['the new line is there'] }, planResponse: PLAN });
  assert.deepStrictEqual([out.source, out.criteria], ['promptContext', ['the new line is there']]);
});

test('a task without a patch still takes its lines from the plan', () => {
  const out = resolveAcceptanceCriteria({ promptContext: { rawText: 'Fix it.' }, planResponse: PLAN });
  assert.strictEqual(out.source, 'plan-derived');
});
