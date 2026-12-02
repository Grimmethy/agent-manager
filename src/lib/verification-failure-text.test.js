'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { renderFailureText } = require('./verification-failure-text.js');

test('renderFailureText handles null', () => {
  assert.equal(renderFailureText(null), '');
  assert.equal(renderFailureText(undefined), '');
});

test('renderFailureText handles strings', () => {
  assert.equal(renderFailureText('test name'), 'test name');
  assert.equal(renderFailureText('a'.repeat(400)), 'a'.repeat(300));
});

test('renderFailureText handles objects with name and message', () => {
  const f = { name: 'test foo', message: 'expected true got false', file: 'x.test.js' };
  const out = renderFailureText(f);
  assert.match(out, /test foo/);
  assert.match(out, /expected true got false/);
  assert.match(out, /\(x\.test\.js\)/);
});

test('renderFailureText handles objects with title and message', () => {
  const f = { title: 'suite > test', message: 'boom' };
  const out = renderFailureText(f);
  assert.match(out, /suite > test/);
  assert.match(out, /boom/);
});

test('renderFailureText falls back to JSON for unknown objects', () => {
  const f = { code: 500, stack: 'err' };
  const out = renderFailureText(f);
  assert.match(out, /code/);
  assert.match(out, /stack/);
});
