'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { classifyDesignDescription, isDesignDescription } = require('../src/review-gate-helpers.js');

test('a cited repo path in prose is never a design description', () => {
  const text = 'the premise check in src/arch-import-premise-check.js:118 is wrong';
  assert.deepStrictEqual(classifyDesignDescription(text), { skip: false, signal: 'path' });
  assert.strictEqual(isDesignDescription(text), false);
});

test('pure prose with no paths, calls, fences or tool shapes is skipped', () => {
  const text = 'The design keeps the review gate simple and leaves the grounding step alone. It reads well and needs no new dependencies.';
  assert.deepStrictEqual(classifyDesignDescription(text), { skip: true, signal: 'none' });
  assert.strictEqual(isDesignDescription(text), true);
});

test('e.g. and i.e. alone do not count as paths', () => {
  const text = 'Keep the wording short, e.g. one sentence, i.e. no lists.';
  assert.deepStrictEqual(classifyDesignDescription(text), { skip: true, signal: 'none' });
});

test('a Files: line forces skip=false', () => {
  const text = 'Here is the plan.\nFiles: thing here';
  assert.deepStrictEqual(classifyDesignDescription(text), { skip: false, signal: 'files-line' });
});

test('a fenced block forces skip=false', () => {
  const text = 'Use this:\n```\nconst x = 1;\n```';
  assert.deepStrictEqual(classifyDesignDescription(text), { skip: false, signal: 'code-fence' });
});

test('a call-like token forces skip=false', () => {
  const text = 'The gate should call runGate() once per draft.';
  assert.deepStrictEqual(classifyDesignDescription(text), { skip: false, signal: 'call' });
});

test('a tool-call shape forces skip=false', () => {
  const text = 'Then emit {"name": "read_file", "arguments": {"offset": 1}} and stop.';
  assert.deepStrictEqual(classifyDesignDescription(text), { skip: false, signal: 'tool-call' });
});

test('null, undefined, numeric and empty inputs return skip=false and never throw', () => {
  for (const input of [null, undefined, 42, '', '   \n\t  ']) {
    assert.deepStrictEqual(classifyDesignDescription(input), { skip: false, signal: 'input' });
    assert.strictEqual(isDesignDescription(input), false);
  }
});

test('a ~100 KB prose draft classifies without throwing', () => {
  const text = 'The design is plain prose with no code in it. '.repeat(2400);
  const started = Date.now();
  const result = classifyDesignDescription(text);
  const elapsedMs = Date.now() - started;
  assert.strictEqual(typeof result.skip, 'boolean');
  assert.strictEqual(result.signal, 'none');
  console.log(`classifyDesignDescription on ${text.length} chars took ${elapsedMs} ms`);
});
