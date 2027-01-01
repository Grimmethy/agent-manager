'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { recordedToolOutputText } = require('../src/recorded-tool-output.js');
const { exitAliasNameFromTool } = require('../src/exit-alias.js');

function outputFor(tier) {
  return recordedToolOutputText([{ tiers: [tier] }]).join('\n');
}

test('tool=grep with no stage and no command emits GREP_EXIT from the tool name', () => {
  const text = outputFor({
    toolCallLog: [{ tool: 'grep', args: { pattern: 'x' }, result: { exitCode: 3, stdout: '', stderr: '' } }],
  });
  assert.ok(text.includes('  GREP_EXIT=3'), text);
});

test('stage unknown still falls through to the command-program alias, not the tool name', () => {
  const text = outputFor({
    stage: 'unknown',
    toolCallLog: [{ tool: 'grep', args: { command: 'rg -n foo src' }, result: { exitCode: 0, stdout: '', stderr: '' } }],
  });
  assert.ok(text.includes('  RG_EXIT=0'), text);
  assert.ok(!text.includes('GREP_EXIT'), text);
});

test('exitAliasNameFromTool returns null for a missing or unknown tool', () => {
  assert.equal(exitAliasNameFromTool({}), null);
  assert.equal(exitAliasNameFromTool({ tool: 'unknown' }), null);
  assert.equal(exitAliasNameFromTool({ tool: 'grep' }), 'GREP_EXIT');
});
