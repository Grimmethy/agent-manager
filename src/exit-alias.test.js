'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { exitAliasName, exitAliasLines } = require('./exit-alias');

test('exitAliasName uppercases and maps non-alnum to underscore', () => {
  assert.equal(exitAliasName('build'), 'BUILD_EXIT');
  assert.equal(exitAliasName('ops run-2'), 'OPS_RUN_2_EXIT');
});

test('exitAliasName returns null for missing, empty, unknown, or non-string', () => {
  assert.equal(exitAliasName(undefined), null);
  assert.equal(exitAliasName(''), null);
  assert.equal(exitAliasName('unknown'), null);
  assert.equal(exitAliasName(42), null);
});

test('exitAliasLines emits one line per non-null exit, token from stage only', () => {
  const tier = {
    stage: 'build',
    toolCallLog: [
      { tool: 'pytest', result: { exitCode: 0 } },
      { tool: 'x', result: { exitCode: null } },
    ],
  };
  const lines = exitAliasLines(tier, (c) => c.result.exitCode);
  assert.deepEqual(lines, ['BUILD_EXIT=0']);
  assert.ok(!lines.some((l) => l.includes('PYTEST')));
});

test('exitAliasLines returns [] when no alias name exists', () => {
  const tier = { stage: 'unknown', toolCallLog: [{ tool: 'a', result: { exitCode: 1 } }] };
  assert.deepEqual(exitAliasLines(tier, (c) => c.result.exitCode), []);
  assert.deepEqual(exitAliasLines({ toolCallLog: [] }, () => 1), []);
});

test('exitAliasLines returns [] for a missing or non-array toolCallLog', () => {
  assert.deepEqual(exitAliasLines({ stage: 'build' }, () => 1), []);
  assert.deepEqual(exitAliasLines({ stage: 'build', toolCallLog: 'nope' }, () => 1), []);
});
