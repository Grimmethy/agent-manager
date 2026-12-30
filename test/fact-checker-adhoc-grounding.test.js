'use strict';

// Gate tests: checkDraft routes its grounding lookup through resolveGrounding (src/grounding-resolver.js).
// HOME and every state path point at a fresh temp dir; nothing here contacts 127.0.0.1:11434.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-adhoc-grounding-'));
process.env.HOME = tmp;
process.env.XDG_STATE_HOME = path.join(tmp, 'state');
process.env.XDG_CONFIG_HOME = path.join(tmp, 'config');
process.env.XDG_DATA_HOME = path.join(tmp, 'data');

const { checkDraft } = require('../src/fact-checker.js');

const repoRoot = fs.mkdtempSync(path.join(tmp, 'repo-'));

function adhocTask(rawText) {
  return { kind: 'adhoc', domain: 'adhoc', id: 'adhoc-test-task', promptContext: { rawText } };
}

// checkDraft returns { flags, groundedFlags, ... }; the gate's own flags are in groundedFlags.
function gateFlags(task, draft) {
  return checkDraft(draft, repoRoot, undefined, [], undefined, task).groundedFlags;
}

function ungroundedFlags(flags) {
  return flags.filter((f) => f.type === 'ungrounded-field');
}

test('a draft citing a value present in the adhoc source passes with no ungrounded-field flag', () => {
  const task = adhocTask('Set the RETRY_BUDGET to 3 for the adhoc worker.');
  const flags = gateFlags(task, 'The adhoc worker uses RETRY_BUDGET, which is 3.');
  assert.deepEqual(ungroundedFlags(flags), []);
});

test('a draft citing an absent value is blocked and the message names the value and the source', () => {
  const task = adhocTask('Set the RETRY_BUDGET to 3 for the adhoc worker.');
  const flags = gateFlags(task, 'The adhoc worker uses PHANTOM_WIDGET_LIMIT, which is 9.');
  const hits = ungroundedFlags(flags).filter((f) => String(f.detail).includes('PHANTOM_WIDGET_LIMIT'));
  assert.ok(hits.length >= 1, 'expected an ungrounded-field flag for PHANTOM_WIDGET_LIMIT');
  const detail = String(hits[0].detail);
  assert.ok(detail.includes('PHANTOM_WIDGET_LIMIT'), 'failure message must contain the value');
  assert.ok(detail.includes('promptContext.rawText'), 'failure message must contain the source identifier');
});

test('an empty adhoc source blocks the draft and the block message names the source', () => {
  const task = adhocTask('');
  const flags = gateFlags(task, 'The adhoc worker uses RETRY_BUDGET, which is 3.');
  const blocks = ungroundedFlags(flags).filter((f) => String(f.detail).includes('missing or empty'));
  assert.equal(blocks.length, 1, 'expected exactly one block flag for the empty source');
  assert.ok(String(blocks[0].detail).includes('promptContext.rawText'), 'block message must name the source');
});

test('a missing adhoc source (no promptContext) blocks the draft and names the source', () => {
  const task = { kind: 'adhoc', domain: 'adhoc', id: 'adhoc-test-task' };
  const flags = gateFlags(task, 'The adhoc worker uses RETRY_BUDGET, which is 3.');
  const blocks = ungroundedFlags(flags).filter((f) => String(f.detail).includes('missing or empty'));
  assert.equal(blocks.length, 1, 'expected exactly one block flag for the missing source');
  assert.ok(String(blocks[0].detail).includes('promptContext.rawText'), 'block message must name the source');
});

test('a whitespace-only adhoc source blocks the draft and the block message names the source', () => {
  const task = adhocTask('   ');
  const flags = gateFlags(task, 'The adhoc worker uses RETRY_BUDGET, which is 3.');
  const blocks = ungroundedFlags(flags).filter((f) => String(f.detail).includes('missing or empty'));
  assert.equal(blocks.length, 1, 'expected exactly one block flag for the whitespace-only source');
  assert.ok(String(blocks[0].detail).includes('promptContext.rawText'), 'block message must name the source');
});

test('a draft citing only a value present in the source leaves that value unflagged', () => {
  const task = adhocTask('Set the RETRY_BUDGET to 3 for the adhoc worker.');
  const flags = gateFlags(task, 'The adhoc worker uses RETRY_BUDGET, which is 3.');
  const details = ungroundedFlags(flags).map((f) => String(f.detail));
  assert.ok(!details.some((d) => d.includes('RETRY_BUDGET')), 'RETRY_BUDGET is in the source and must not be flagged');
});

test('with one grounded and one absent value, only the absent value is flagged', () => {
  const task = adhocTask('Set the RETRY_BUDGET to 3 for the adhoc worker.');
  const flags = gateFlags(task, 'The adhoc worker uses RETRY_BUDGET and PHANTOM_WIDGET_LIMIT, which is 9.');
  const details = ungroundedFlags(flags).map((f) => String(f.detail));
  assert.ok(details.some((d) => d.includes('PHANTOM_WIDGET_LIMIT')), 'expected PHANTOM_WIDGET_LIMIT to be flagged');
  assert.ok(!details.some((d) => d.includes('RETRY_BUDGET')), 'RETRY_BUDGET is in the source and must not be flagged');
});

const GENERATED = { kind: 'adhoc', domain: 'adhoc', id: 'project-search-x-1', promptContext: { projectTag: 'x' } };
const withSource = (draft, source, task) => ungroundedFlags(checkDraft(draft, repoRoot, source, [], undefined, task).groundedFlags);

test('a generated adhoc-domain task without rawText is checked against the gathered source, not refused', () => {
  for (const task of [GENERATED, adhocTask('  ')]) {
    assert.deepEqual(withSource('The worker uses RETRY_BUDGET, which is 3.', 'The glossary names RETRY_BUDGET.', task), []);
    assert.ok(withSource('The worker uses PHANTOM_WIDGET_LIMIT, which is 9.', 'The glossary names RETRY_BUDGET.', task).some((f) => f.citedValue === 'PHANTOM_WIDGET_LIMIT'));
  }
});

test('a task with rawText is still checked against rawText only: the gathered source does not vouch for a value', () => {
  const flags = withSource('It sets PHANTOM_WIDGET_LIMIT, which is 9.', 'A tool printed PHANTOM_WIDGET_LIMIT.', adhocTask('Raise LANE_LIMIT.'));
  assert.ok(flags.some((f) => f.citedValue === 'PHANTOM_WIDGET_LIMIT'));
});

test('a blank gathered source does not stand in for a missing request', () => {
  assert.equal(withSource('Uses RETRY_BUDGET.', ' \n', GENERATED).filter((f) => String(f.detail).includes('missing or empty')).length, 1);
});
