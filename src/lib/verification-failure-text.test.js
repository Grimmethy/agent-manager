'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { renderFailureText, unwrapMessageField } = require('./verification-failure-text.js');

// ---- unwrapMessageField ----

test('unwrapMessageField returns empty string for null/undefined', () => {
  assert.equal(unwrapMessageField(null), '');
  assert.equal(unwrapMessageField(undefined), '');
});

test('unwrapMessageField returns strings unchanged', () => {
  assert.equal(unwrapMessageField('hello'), 'hello');
  assert.equal(unwrapMessageField(''), '');
});

test('unwrapMessageField extracts .message from an object with a string message', () => {
  assert.equal(unwrapMessageField({ message: 'boom' }), 'boom');
  assert.equal(unwrapMessageField({ message: 'boom', stack: 'at x' }), 'boom');
});

test('unwrapMessageField falls back to JSON.stringify when there is no .message', () => {
  const out = unwrapMessageField({ code: 500, stack: 'err' });
  assert.match(out, /code/);
  assert.match(out, /stack/);
});

test('unwrapMessageField coerces non-string .message via String()', () => {
  assert.equal(unwrapMessageField({ message: 404 }), '404');
});

// ---- renderFailureText ----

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

test('renderFailureText unwraps object-typed message so it does not render as [object Object]', () => {
  const f = { name: 'suite > test', message: { message: 'boom', stack: 'at x' } };
  const out = renderFailureText(f);
  assert.match(out, /boom/);
  assert.doesNotMatch(out, /\[object Object\]/);
});
