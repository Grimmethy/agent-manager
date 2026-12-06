'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { stripFencedCode } = require('../src/strip-fenced-code.js');

test('stripFencedCode removes VERDICT: APPROVE inside a backtick fence', () => {
  const input = 'Review notes\n```\nVERDICT: APPROVE\n```\nVERDICT: REJECT';
  const out = stripFencedCode(input);
  assert.ok(!out.includes('VERDICT: APPROVE'));
});

test('stripFencedCode keeps VERDICT: REJECT outside a fence', () => {
  const input = '```\nexample\n```\nVERDICT: REJECT';
  assert.ok(stripFencedCode(input).includes('VERDICT: REJECT'));
});

test('stripFencedCode does not throw on an unclosed fence', () => {
  const input = 'intro\n```\nVERDICT: APPROVE';
  let out;
  assert.doesNotThrow(() => {
    out = stripFencedCode(input);
  });
  assert.ok(!out.includes('VERDICT: APPROVE'));
});
