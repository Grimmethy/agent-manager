'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { renderFailureText, unwrapMessageField, summarizeRunnerFailures } = require('./verification-failure-text.js');
const fs = require('fs');
const os = require('os');
const path = require('path');
// HUB1327 3/3: redirect HOME to a temp dir; these helpers touch no live state.
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'verification-failure-text-home-'));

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

// ---- HUB1327 1/3: non-string message objects must not render as [object Object] ----

test('unwrapMessageField renders a plain-object message as JSON, not [object Object]', () => {
  const out = unwrapMessageField({ message: { code: 'E1' } });
  assert.match(out, /"code":"E1"/);
  assert.doesNotMatch(out, /\[object Object\]/);
});

test('unwrapMessageField returns [failure] for a circular object-typed message without throwing', () => {
  const circular = {};
  circular.self = circular;
  assert.equal(unwrapMessageField({ message: circular }), '[failure]');
});

test('unwrapMessageField does not render an array-of-objects message as [object Object]', () => {
  const out = unwrapMessageField({ message: [{ a: 1 }] });
  assert.doesNotMatch(out, /\[object Object\]/);
});

test('renderFailureText with a nested plain-object message does not render [object Object]', () => {
  const out = renderFailureText({ name: 't', message: { message: { code: 'E1' } } });
  assert.match(out, /"code":"E1"/);
  assert.doesNotMatch(out, /\[object Object\]/);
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

// ---- HUB1327 3/3: failure-text tests (1)-(3) ----

test('renderFailureText (1): a deeply nested plain-object message renders without [object Object]', () => {
  const out = renderFailureText({ title: 't', message: { nested: { deep: 'x' } } });
  assert.match(out, /deep/);
  assert.doesNotMatch(out, /\[object Object\]/);
});

test('renderFailureText (2): an Error object yields its message', () => {
  assert.equal(renderFailureText(new Error('boom')), 'Error: boom');
});

test('summarizeRunnerFailures (3): mixed failure types give the expected summary', () => {
  const out = summarizeRunnerFailures(['plain name', { name: 't2', message: 'bad' }, new Error('boom'), null, { message: { code: 'E1' } }]);
  assert.equal(out, 'plain name, t2: bad, Error: boom, : {"code":"E1"}');
  assert.doesNotMatch(out, /\[object Object\]/);
});

test('renderFailureText unwraps object-typed message so it does not render as [object Object]', () => {
  const f = { name: 'suite > test', message: { message: 'boom', stack: 'at x' } };
  const out = renderFailureText(f);
  assert.match(out, /boom/);
  assert.doesNotMatch(out, /\[object Object\]/);
});
