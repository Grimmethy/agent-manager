'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { allowedExitAliases, formatAllowedExitAliasesLine } = require('../src/allowed-exit-aliases.js');

test('empty draftAttempts returns an empty array', () => {
  assert.deepEqual(allowedExitAliases([]), []);
});

test('undefined draftAttempts returns an empty array', () => {
  assert.deepEqual(allowedExitAliases(undefined), []);
});

test('single recorded exit with tool name derives alias', () => {
  const aliases = allowedExitAliases([{
    tiers: [{
      toolCallLog: [{ tool: 'grep', result: { exitCode: 3, stdout: '', stderr: '' } }],
    }],
  }]);
  assert.deepEqual(aliases, ['GREP_EXIT=3']);
});

test('stage-based alias uses the tier stage, not the tool name', () => {
  const aliases = allowedExitAliases([{
    tiers: [{
      stage: 'grep',
      toolCallLog: [{ tool: 'run_bash', result: { exitCode: 0, stdout: '', stderr: '' } }],
    }],
  }]);
  assert.deepEqual(aliases, ['GREP_EXIT=0']);
});

test('command-derived alias takes precedence over tool name when stage is unknown', () => {
  const aliases = allowedExitAliases([{
    tiers: [{
      stage: 'unknown',
      toolCallLog: [{ tool: 'grep', args: { command: 'rg -n foo src' }, result: { exitCode: 0, stdout: '', stderr: '' } }],
    }],
  }]);
  assert.deepEqual(aliases, ['RG_EXIT=0']);
});

test('multiple calls deduplicate aliases', () => {
  const aliases = allowedExitAliases([{
    tiers: [
      { toolCallLog: [{ tool: 'grep', result: { exitCode: 3, stdout: '', stderr: '' } }] },
      { toolCallLog: [{ tool: 'grep', result: { exitCode: 3, stdout: '', stderr: '' } }] },
    ],
  }]);
  assert.deepEqual(aliases, ['GREP_EXIT=3']);
});

test('aliases are sorted alphabetically', () => {
  const aliases = allowedExitAliases([{
    tiers: [
      { toolCallLog: [{ tool: 'grep', result: { exitCode: 3, stdout: '', stderr: '' } }] },
      { toolCallLog: [{ tool: 'run_bash', result: { exitCode: 0, stdout: '', stderr: '' } }] },
    ],
  }]);
  assert.deepEqual(aliases, ['GREP_EXIT=3', 'RUN_BASH_EXIT=0']);
});

test('tier with no stage and no command falls back to tool name', () => {
  const aliases = allowedExitAliases([{
    tiers: [{
      toolCallLog: [{ tool: 'find', result: { exitCode: 1, stdout: '', stderr: '' } }],
    }],
  }]);
  assert.deepEqual(aliases, ['FIND_EXIT=1']);
});

test('formatAllowedExitAliasesLine returns "none" for empty array', () => {
  assert.equal(formatAllowedExitAliasesLine([]), 'ALLOWED EXIT ALIASES: none');
});

test('formatAllowedExitAliasesLine returns "none" for undefined input', () => {
  assert.equal(formatAllowedExitAliasesLine(undefined), 'ALLOWED EXIT ALIASES: none');
});

test('formatAllowedExitAliasesLine formats a single alias', () => {
  assert.equal(formatAllowedExitAliasesLine(['GREP_EXIT=3']), 'ALLOWED EXIT ALIASES: GREP_EXIT=3');
});

test('formatAllowedExitAliasesLine formats multiple aliases comma-separated', () => {
  assert.equal(
    formatAllowedExitAliasesLine(['GREP_EXIT=3', 'RUN_BASH_EXIT=0']),
    'ALLOWED EXIT ALIASES: GREP_EXIT=3, RUN_BASH_EXIT=0'
  );
});

test('full round-trip: empty draftAttempts produces "none" line', () => {
  const aliases = allowedExitAliases([]);
  assert.equal(formatAllowedExitAliasesLine(aliases), 'ALLOWED EXIT ALIASES: none');
});

test('full round-trip: single recorded exit produces formatted line', () => {
  const aliases = allowedExitAliases([{
    tiers: [{
      toolCallLog: [{ tool: 'grep', result: { exitCode: 3, stdout: '', stderr: '' } }],
    }],
  }]);
  assert.equal(formatAllowedExitAliasesLine(aliases), 'ALLOWED EXIT ALIASES: GREP_EXIT=3');
});
