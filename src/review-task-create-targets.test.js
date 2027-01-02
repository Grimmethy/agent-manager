'use strict';

// review-task.js reads its config at load time (same preamble as io-avoidance-prompts.test.js): a temp repo root, executed verification off.
process.env.AGENT_MANAGER_REPO_ROOT = require('node:os').tmpdir();
process.env.AGENT_MANAGER_PIPELINE_DIR = process.env.AGENT_MANAGER_REPO_ROOT;
process.env.AGENT_MANAGER_REVIEW_EXECUTED_VERIFY = 'false';

const test = require('node:test');
const assert = require('node:assert');
require('./task-sources.js');
const { buildVerdictPrompt } = require('./review-task.js');

const BLOCK_HEADER = '--- Create targets (not yet applied) ---';
const PRE_APPLY_WORDING = 'expected pre-apply state of a create, not evidence of fabrication';
const FABRICATION_WORDING = 'Only "exists": false WITHOUT isCreateTarget is evidence toward fabrication.';

function taskWith(implementResponse) {
  return {
    title: 'add a helper', domain: 'adhoc', source: 'manual', planResponse: '1. add a helper file.',
    implementResponse, promptContext: { rawText: 'x' },
  };
}

test('a create-file edit yields its path in a create-target block with the pre-apply wording', () => {
  const task = taskWith(JSON.stringify([{ mode: 'create', file: 'src/new-helper.js', content: 'module.exports = 1;' }]));
  const prompt = buildVerdictPrompt(task, { flags: [] }, '');
  assert.ok(prompt.includes(BLOCK_HEADER), 'create-target block header present');
  const block = prompt.slice(prompt.indexOf(BLOCK_HEADER));
  assert.match(block, /- src\/new-helper\.js/);
  assert.ok(block.includes(PRE_APPLY_WORDING), 'pre-apply wording present in the block');
  assert.ok(block.includes('The fabrication rule below still applies to every other path.'));
});

test('a non-create missing path keeps the fabrication wording and gets no create-target block', () => {
  const task = taskWith(JSON.stringify([{ mode: 'edit', file: 'src/missing.js', find: 'a', replace: 'b' }]));
  const prompt = buildVerdictPrompt(task, { flags: [{ kind: 'missing-file', file: 'src/missing.js' }] }, '');
  assert.doesNotMatch(prompt, /--- Create targets \(not yet applied\) ---/);
  assert.ok(prompt.includes(FABRICATION_WORDING), 'fabrication wording still present');
  assert.doesNotMatch(prompt, /- src\/missing\.js/);
});

test('an empty implementResponse yields no create-target block', () => {
  const task = taskWith('');
  const prompt = buildVerdictPrompt(task, { flags: [] }, '');
  assert.ok(!prompt.includes(BLOCK_HEADER), 'no create-target block when there are no create targets');
  assert.ok(prompt.includes(FABRICATION_WORDING), 'fabrication wording still present');
});

test('two create edits yield both paths as bullets in a single create-target block', () => {
  const task = taskWith(JSON.stringify([
    { mode: 'create', file: 'src/a-helper.js', content: '1' },
    { mode: 'create', file: 'src/b-helper.js', content: '2' },
  ]));
  const prompt = buildVerdictPrompt(task, { flags: [] }, '');
  assert.strictEqual(prompt.split(BLOCK_HEADER).length - 1, 1, 'exactly one create-target block');
  const block = prompt.slice(prompt.indexOf(BLOCK_HEADER));
  assert.match(block, /- src\/a-helper\.js/);
  assert.match(block, /- src\/b-helper\.js/);
  assert.ok(block.includes(PRE_APPLY_WORDING), 'pre-apply wording present in the block');
});

test('two create edits: exactly one header, one bullet per created file, bullets in edit order', () => {
  const task = taskWith(JSON.stringify([
    { mode: 'create', file: 'src/first-new.js', content: '1' },
    { mode: 'create', file: 'src/second-new.js', content: '2' },
  ]));
  const prompt = buildVerdictPrompt(task, { flags: [] }, '');
  assert.strictEqual(prompt.split(BLOCK_HEADER).length - 1, 1, 'exactly one create-target header');
  const block = prompt.slice(prompt.indexOf(BLOCK_HEADER));
  const bulletCounts = ['src/first-new.js', 'src/second-new.js'].map((p) => block.split(`- ${p}`).length - 1);
  assert.deepStrictEqual(bulletCounts, [1, 1], 'exactly one bullet per created file');
  const first = block.indexOf('- src/first-new.js');
  const second = block.indexOf('- src/second-new.js');
  assert.ok(first > -1 && second > -1, 'both bullets present');
  assert.ok(first < second, 'bullets appear in the order the create edits appear in the response');
});

test('a mixed create and edit response lists only the create path in the block', () => {
  const task = taskWith(JSON.stringify([
    { mode: 'create', file: 'src/new-file.js', content: 'x' },
    { mode: 'edit', file: 'src/existing.js', find: 'a', replace: 'b' },
  ]));
  const prompt = buildVerdictPrompt(task, { flags: [] }, '');
  const block = prompt.slice(prompt.indexOf(BLOCK_HEADER));
  assert.match(block, /- src\/new-file\.js/);
  assert.doesNotMatch(block, /- src\/existing\.js/);
});

test('a create-only edit: the create-target block carries the pre-apply wording and never the fabrication sentence', () => {
  const task = taskWith(JSON.stringify([{ mode: 'create', file: 'src/only-new.js', content: 'module.exports = 1;' }]));
  const prompt = buildVerdictPrompt(task, { flags: [] }, '');
  assert.ok(prompt.includes(BLOCK_HEADER), 'create-target block header present');
  const start = prompt.indexOf(BLOCK_HEADER);
  const preApplyAt = prompt.indexOf(PRE_APPLY_WORDING, start);
  assert.ok(preApplyAt > -1, 'pre-apply wording present after the header');
  // The block ends at the end of the pre-apply line; the fabrication rule follows it in the prompt and is not part of the block.
  const lineEnd = prompt.indexOf('\n', preApplyAt);
  const block = prompt.slice(start, lineEnd === -1 ? prompt.length : lineEnd);
  assert.match(block, /- src\/only-new\.js/);
  assert.ok(block.includes(PRE_APPLY_WORDING), 'pre-apply wording present in the block');
  assert.ok(!block.includes(FABRICATION_WORDING), 'fabrication sentence must not appear inside the create-target block');
});
