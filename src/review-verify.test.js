'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { capFailureMessages } = require('./review-verify.js');

describe('capFailureMessages', () => {
  it('returns empty array unchanged when given empty array', () => {
    const result = capFailureMessages([], 100);
    assert.deepEqual(result, []);
  });

  it('returns non-array input unchanged', () => {
    const input = { message: 'test' };
    const result = capFailureMessages(input, 100);
    assert.equal(result, input);
  });

  it('keeps first failure message intact regardless of length', () => {
    const longMsg = 'x'.repeat(1000);
    const failures = [{ name: 'test1', message: longMsg }];
    const result = capFailureMessages(failures, 50);
    assert.equal(result[0].message, longMsg);
    assert.equal(result[0].name, 'test1');
  });

  it('caps later failure messages and adds marker', () => {
    const longMsg = 'x'.repeat(100);
    const failures = [
      { name: 'test1', message: 'short' },
      { name: 'test2', message: longMsg },
    ];
    const result = capFailureMessages(failures, 50);
    assert.equal(result[0].message, 'short');
    assert.equal(result[1].name, 'test2');
    assert.ok(result[1].message.endsWith('[Gate output truncated: 50 characters dropped]'));
    // 50 (kept) + 1 (newline) + 46 (marker) = 97
    assert.equal(result[1].message.length, 97);
  });

  it('preserves all test names even when capping', () => {
    const failures = [
      { name: 'test1', message: 'msg1' },
      { name: 'test2', message: 'msg2' },
      { name: 'test3', message: 'msg3' },
    ];
    const result = capFailureMessages(failures, 10);
    assert.deepEqual(result.map((f) => f.name), ['test1', 'test2', 'test3']);
  });

  it('caps each message individually when total exceeds MAX_OUTPUT_CHARS', () => {
    const longMsg = 'y'.repeat(5000);
    const failures = [
      { name: 'test1', message: 'short1' },
      { name: 'test2', message: longMsg },
      { name: 'test3', message: 'short3' },
    ];
    const result = capFailureMessages(failures, 4000);
    assert.equal(result[0].message, 'short1');
    assert.ok(result[1].message.endsWith('[Gate output truncated: 1000 characters dropped]'));
    assert.equal(result[2].message, 'short3');
    assert.deepEqual(result.map((f) => f.name), ['test1', 'test2', 'test3']);
  });

  it('handles messages shorter than max without capping', () => {
    const failures = [
      { name: 'test1', message: 'short1' },
      { name: 'test2', message: 'short2' },
    ];
    const result = capFailureMessages(failures, 100);
    assert.equal(result[0].message, 'short1');
    assert.equal(result[1].message, 'short2');
  });

  it('handles null/undefined messages gracefully', () => {
    const failures = [
      { name: 'test1', message: null },
      { name: 'test2', message: undefined },
    ];
    const result = capFailureMessages(failures, 100);
    assert.equal(result[0].message, null);
    assert.equal(result[1].message, '');
  });
});

describe('capFailureMessages with test names (plain strings)', () => {
  it('passes every name through as the same string, in order', () => {
    const names = ['first red test', 'end to end with real git: stale checkout', 'x'.repeat(5000)];
    const result = capFailureMessages(names, 10);
    assert.deepEqual(result, names);
    for (const n of result) assert.equal(typeof n, 'string');
  });

  it('keeps the differential check working: a name that also fails on the base is not new', () => {
    const { parseNodeTestFailures } = require('./scoped-test-runner.js');
    const withDiff = capFailureMessages(parseNodeTestFailures('not ok 1 - already red on the base\nok 2 - fine\nnot ok 3 - broken by the diff\n'), 4000);
    const onBase = parseNodeTestFailures('not ok 1 - already red on the base\nok 2 - fine\nok 3 - broken by the diff\n');
    assert.deepEqual(withDiff.filter((n) => !onBase.includes(n)), ['broken by the diff']);
    assert.deepEqual(withDiff.filter((n) => onBase.includes(n)), ['already red on the base']);
  });

  it('unwraps an object message to its text, never [object Object]', () => {
    const result = capFailureMessages([{ name: 'test1', message: { message: 'inner text' } }], 100);
    assert.equal(result[0].name, 'test1');
    assert.equal(result[0].message, 'inner text');
    assert.ok(!result[0].message.includes('[object Object]'));
  });

  it('caps objects and leaves names alone in a mixed list', () => {
    const result = capFailureMessages(['a name', { name: 't', message: 'y'.repeat(30) }], 10);
    assert.equal(result[0], 'a name');
    assert.equal(result[1].name, 't');
    assert.match(result[1].message, /^y{10}\n\[Gate output truncated: 20 characters dropped\]$/);
  });
});
