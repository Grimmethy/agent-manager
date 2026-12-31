'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { groundingRule } = require('../src/grounding-rule.js');

test('returns a non-empty string for non-string input without throwing', () => {
  for (const input of [undefined, null, 42, {}, '']) {
    let out;
    assert.doesNotThrow(() => { out = groundingRule(input); });
    assert.equal(typeof out, 'string');
    assert.ok(out.length > 0);
  }
});

test('reports compile status "unknown" when grounding has no compile result', () => {
  const out = groundingRule('File: src/agent-slug.js\nfunction slug(x) { return x; }');
  assert.ok(out.includes("'unknown'"));
});

test('does not ask for the unknown line when grounding mentions a compile result', () => {
  const out = groundingRule('Compile result: exit 0, no errors');
  assert.ok(!out.includes("'unknown'"));
});

test('every instruction names the URL, ALLCAPS_UNDERSCORE, placeholder and new-declaration rules', () => {
  for (const input of [undefined, '', 'compile ok', 'no result here']) {
    const out = groundingRule(input);
    assert.ok(out.includes('ALLCAPS_UNDERSCORE'));
    assert.ok(out.includes('URL'));
    assert.ok(/placeholder/i.test(out));
    assert.ok(/declares? on an added line/i.test(out));
  }
});
