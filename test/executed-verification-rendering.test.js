'use strict';

// Tests for src/lib/verification-failure-text.js: renderFailureText, failedEntries, summarizeRunnerFailures.

const test = require('node:test');
const assert = require('node:assert/strict');
const { renderFailureText, failedEntries, summarizeRunnerFailures } = require('../src/lib/verification-failure-text.js');

test('renderFailureText: handles string input', () => {
  assert.equal(renderFailureText('test-foo'), 'test-foo');
  assert.equal(renderFailureText('a'.repeat(400)), 'a'.repeat(300));
});

test('renderFailureText: handles object with name and message', () => {
  const f = { name: 'test-foo', message: 'expected true got false', file: 'src/a.js' };
  const result = renderFailureText(f);
  assert.ok(result.includes('test-foo'));
  assert.ok(result.includes('expected true got false'));
  assert.ok(result.includes('src/a.js'));
  assert.ok(!result.includes('[object Object]'));
});

test('renderFailureText: handles object with title instead of name', () => {
  const f = { title: 'test-bar', message: 'assertion failed' };
  const result = renderFailureText(f);
  assert.ok(result.includes('test-bar'));
  assert.ok(result.includes('assertion failed'));
});

test('renderFailureText: falls back to JSON.stringify for nested objects', () => {
  const f = { error: { code: 'ERR_TEST', details: { line: 42 } } };
  const result = renderFailureText(f);
  assert.ok(result.includes('ERR_TEST'));
  assert.ok(result.includes('42'));
});

test('renderFailureText: returns empty string for null/undefined', () => {
  assert.equal(renderFailureText(null), '');
  assert.equal(renderFailureText(undefined), '');
});

test('failedEntries: returns array of rendered strings', () => {
  const failures = [
    'test-a',
    { name: 'test-b', message: 'fail' },
    { title: 'test-c' },
  ];
  const entries = failedEntries(failures);
  assert.equal(entries.length, 3);
  assert.equal(entries[0], 'test-a');
  assert.ok(entries[1].includes('test-b'));
  assert.ok(entries[2].includes('test-c'));
});

test('failedEntries: filters out empty strings', () => {
  const failures = [null, undefined, 'valid'];
  const entries = failedEntries(failures);
  assert.equal(entries.length, 1);
  assert.equal(entries[0], 'valid');
});

test('summarizeRunnerFailures: returns comma-separated list capped at 5', () => {
  const failures = [];
  for (let i = 0; i < 10; i++) {
    failures.push({ name: `test-${i}` });
  }
  const summary = summarizeRunnerFailures(failures);
  assert.ok(summary.includes('test-0'));
  assert.ok(summary.includes('test-4'));
  assert.ok(!summary.includes('test-5'));
  assert.ok(!summary.includes('test-9'));
});

test('summarizeRunnerFailures: returns empty string for empty array', () => {
  assert.equal(summarizeRunnerFailures([]), '');
  assert.equal(summarizeRunnerFailures(null), '');
  assert.equal(summarizeRunnerFailures(undefined), '');
});

test('guard: no [object Object] in rendered output for object failures', () => {
  const failures = [
    { name: 'test-foo', message: 'expected true got false' },
    { error: { code: 'ERR', details: {} } },
  ];
  const entries = failedEntries(failures);
  for (const entry of entries) {
    assert.ok(!entry.includes('[object Object]'), `Entry should not contain [object Object]: ${entry}`);
  }
});
