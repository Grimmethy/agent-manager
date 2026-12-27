'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { renderFailureText } = require('./verification-failure-text.js');

test('renderFailureText renders an object failure as readable text', () => {
  const out = renderFailureText({ name: 'x', file: 'a.js', message: 'boom' });
  assert.equal(typeof out, 'string');
  assert.ok(out.includes('boom'), `expected 'boom' in output, got: ${out}`);
  assert.ok(!out.includes('[object Object]'), `unexpected [object Object] in output: ${out}`);
});

test('renderFailureText handles null input', () => {
  assert.equal(renderFailureText(null), '');
});

test('renderFailureText passes through plain strings', () => {
  assert.equal(renderFailureText('plain'), 'plain');
});

test('renderFailureText renders a title-only object as readable text', () => {
  const out = renderFailureText({ title: 'my test' });
  assert.ok(out.includes('my test'), `expected title in output, got: ${out}`);
  assert.ok(!out.includes('[object Object]'), `unexpected [object Object] in output: ${out}`);
});
