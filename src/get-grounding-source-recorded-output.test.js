'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for recorded tool output grounding (2026-11-03)
// Verifies that values produced by commands run during a task are available
// to the fact-check gate as grounding, not just static source files.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { test } = require('node:test');

// Set up required env vars before requiring the module (config.js needs them)
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-test-'));
process.env.AGENT_MANAGER_REPO_ROOT = tmpDir;
process.env.AGENT_MANAGER_PIPELINE_DIR = tmpDir;

// The module under test
const { extractRecordedToolOutput } = require('./get-grounding-source.js');

// Helper: build a task with draftAttempts containing toolCallLog
function buildTaskWithToolCalls(toolCallsByStage) {
  const draftAttempts = [];
  const tiers = [];
  for (const [stage, calls] of Object.entries(toolCallsByStage)) {
    tiers.push({ stage, toolCallLog: calls });
  }
  draftAttempts.push({ tiers });
  return { draftAttempts };
}

test('extractRecordedToolOutput: extracts grep exit code from toolCallLog', () => {
  const task = buildTaskWithToolCalls({
    grep: [{
      tool: 'run_bash',
      args: { command: 'grep -n "pattern" file.js' },
      result: { exitCode: 0, stdout: '42:const x = 1;', stderr: '' }
    }]
  });

  const outputs = extractRecordedToolOutput(task.draftAttempts);
  assert.ok(outputs.length > 0, 'should extract at least one output');
  const combined = outputs.join('\n');
  assert.ok(combined.includes('exit_code=0'), `expected exit_code=0 in output, got: ${combined}`);
  assert.ok(combined.includes('42:const x = 1;'), `expected grep output in result, got: ${combined}`);
});

test('extractRecordedToolOutput: returns empty array when no toolCallLog present', () => {
  const task = { draftAttempts: [] };
  const outputs = extractRecordedToolOutput(task.draftAttempts);
  assert.deepStrictEqual(outputs, [], 'should return empty array for no attempts');
});

test('extractRecordedToolOutput: handles malformed toolCallLog gracefully', () => {
  const task = buildTaskWithToolCalls({
    grep: [{
      tool: 'run_bash',
      args: null,
      result: null
    }, {
      // missing result
      tool: 'read_file'
    }]
  });

  const outputs = extractRecordedToolOutput(task.draftAttempts);
  // Should not throw, should handle gracefully
  assert.ok(Array.isArray(outputs), 'should return array even with malformed data');
});

test('extractRecordedToolOutput: captures output from multiple stages', () => {
  const task = buildTaskWithToolCalls({
    grep: [{
      tool: 'run_bash',
      args: { command: 'grep "foo"' },
      result: { exitCode: 1, stdout: '', stderr: 'no match' }
    }],
    edit: [{
      tool: 'edit_file',
      args: { path: 'src/test.js', find: 'old', replace: 'new' },
      result: { exitCode: 0, stdout: 'edited', stderr: '' }
    }]
  });

  const outputs = extractRecordedToolOutput(task.draftAttempts);
  const combined = outputs.join('\n');
  assert.ok(combined.includes('exit_code=1'), 'should capture first stage exit code');
  assert.ok(combined.includes('exit_code=0'), 'should capture second stage exit code');
  assert.ok(combined.includes('no match'), 'should capture stderr');
  assert.ok(combined.includes('edited'), 'should capture stdout');
});

test('extractRecordedToolOutput: handles HUB0879-01 scenario (GREP_EXIT in adhoc)', () => {
  // Simulating the actual structure from the task's execution
  const task = buildTaskWithToolCalls({
    grep: [{
      tool: 'run_bash',
      args: { command: 'grep -c "ungrounded-field" src/fact-checker.js' },
      result: { exitCode: 1, stdout: '0', stderr: '' }
    }]
  });

  const outputs = extractRecordedToolOutput(task.draftAttempts);
  const combined = outputs.join('\n');
  assert.ok(combined.includes('exit_code=1'), `expected exit_code=1 in output, got: ${combined}`);
  assert.ok(combined.includes('0'), `expected grep count "0" in output, got: ${combined}`);
});

test('extractRecordedToolOutput: handles null/undefined draftAttempts', () => {
  assert.deepStrictEqual(extractRecordedToolOutput(null), []);
  assert.deepStrictEqual(extractRecordedToolOutput(undefined), []);
  assert.deepStrictEqual(extractRecordedToolOutput('not array'), []);
});

test('extractRecordedToolOutput: captures large stdout', () => {
  const largeStdout = 'x'.repeat(10000);
  const task = buildTaskWithToolCalls({
    bash: [{
      tool: 'run_bash',
      args: { command: 'echo "large"' },
      result: { exitCode: 0, stdout: largeStdout, stderr: '' }
    }]
  });

  const outputs = extractRecordedToolOutput(task.draftAttempts);
  const combined = outputs.join('\n');
  assert.ok(combined.includes(largeStdout), 'should capture full stdout');
});

console.log('All tests passed!');

{
  const { test: aliasTest } = require('node:test');
  const assertA = require('node:assert/strict');
  const { recordedToolOutputText: renderOut } = require('./recorded-tool-output.js');
  const { exitAliasName: aliasName } = require('./exit-alias.js');
  const GREP = aliasName('grep');
  const tier = (stage, toolCallLog) => ({ attempt: 1, tiers: [{ stage, toolCallLog }] });
  const call = (tool, exitCode) => ({ tool, args: {}, result: { exitCode, stdout: '', stderr: '' } });

  aliasTest('exit alias: stage grep, exits 0 and 1 -> GREP_EXIT once each, exit_code kept', () => {
    const out = renderOut([tier('grep', [call('run_bash', 0), call('run_bash', 1)])]).join('\n');
    assertA.equal(out.split(GREP + '=0').length - 1, 1);
    assertA.equal(out.split(GREP + '=1').length - 1, 1);
    assertA.ok(out.includes('exit_code=0'));
    assertA.ok(out.includes('exit_code=1'));
  });

  aliasTest('exit alias: token derives from stage, never from tool name', () => {
    const out = renderOut([tier('grep', [call('run_bash', 0)])]).join('\n');
    const tokens = out.match(/[A-Z0-9_]+_EXIT=/g) || [];
    assertA.ok(tokens.length > 0);
    for (const t of tokens) assertA.equal(t, GREP + '=');
    assertA.ok(!out.includes('RUN_BASH_EXIT'));
  });

  aliasTest('exit alias: missing or unknown stage emits no _EXIT line', () => {
    const noStage = renderOut([{ attempt: 1, tiers: [{ toolCallLog: [call('run_bash', 0)] }] }]).join('\n');
    const unknown = renderOut([tier('unknown', [call('run_bash', 0)])]).join('\n');
    assertA.ok(!/_EXIT=/.test(noStage));
    assertA.ok(!/_EXIT=/.test(unknown));
  });

  aliasTest('exit alias: null call and string result do not throw', () => {
    const weird = [tier('grep', [null, { tool: 'run_bash', result: 'oops' }, call('run_bash', 2)])];
    const out = renderOut(weird).join('\n');
    assertA.ok(out.includes(GREP + '=2'));
    assertA.equal(out.split('_EXIT=').length - 1, 1);
  });

  aliasTest('exit alias: stage-less grep run with exit 3 emits GREP_EXIT=3', () => {
    const stageless = { attempt: 1, tiers: [{ toolCallLog: [{ tool: 'run_bash', args: { command: 'grep -n "x" src/a.js' }, result: { exitCode: 3, stdout: '', stderr: '' } }] }] };
    const out = renderOut([stageless]).join('\n');
    assertA.ok(out.includes(GREP + '=3'), out);
    assertA.ok(out.includes('exit_code=3'));
  });

  aliasTest('recorded output: exit 0 kept with exact entry and alias line', () => {
    const out = renderOut([tier('grep', [call('run_bash', 0)])]);
    assertA.deepEqual(out, ['[stage=grep]   tool=run_bash exit_code=0\n  ' + GREP + '=0']);
  });

  aliasTest('recorded output: null or missing exit code and empty streams emit nothing', () => {
    const nullExit = { tool: 'run_bash', args: {}, result: { exitCode: null, stdout: '', stderr: '' } };
    const noExit = { tool: 'run_bash', args: {}, result: { stdout: '', stderr: '' } };
    assertA.deepEqual(renderOut([tier('grep', [nullExit, noExit])]), []);
  });

  aliasTest('recorded output: whitespace-only streams are not emitted', () => {
    const ws = { tool: 'run_bash', args: {}, result: { stdout: '   \n', stderr: '\t\n' } };
    assertA.deepEqual(renderOut([tier('grep', [ws])]), []);
  });

  aliasTest('recorded output: stdout and stderr both emitted without exit code', () => {
    const both = { tool: 'run_bash', args: {}, result: { stdout: 'out-text', stderr: 'err-text' } };
    assertA.deepEqual(renderOut([tier('grep', [both])]), [
      '[stage=grep]   tool=run_bash stdout:\nout-text\n  tool=run_bash stderr:\nerr-text',
    ]);
  });

  aliasTest('recorded output: unknown stage and tool default to unknown', () => {
    const anon = { args: {}, result: { stdout: 'x', stderr: '' } };
    assertA.deepEqual(renderOut([{ attempt: 1, tiers: [{ toolCallLog: [anon] }] }]), [
      '[stage=unknown]   tool=unknown stdout:\nx',
    ]);
  });

  aliasTest('recorded output: stage-less run takes alias from command, not tool name', () => {
    const cmd = { tool: 'run_bash', args: { command: 'grep -n "x" src/a.js' }, result: { exitCode: 3, stdout: '', stderr: '' } };
    const out = renderOut([{ attempt: 1, tiers: [{ toolCallLog: [cmd] }] }]);
    assertA.deepEqual(out, ['[stage=unknown]   tool=run_bash exit_code=3\n  ' + GREP + '=3']);
    assertA.ok(!out.join('\n').includes('RUN_BASH_EXIT'));
  });

  aliasTest('recorded output: malformed calls and bad containers yield exactly []', () => {
    assertA.deepEqual(renderOut([tier('grep', [null, { tool: 'run_bash', args: null, result: null }, { tool: 'read_file' }])]), []);
    assertA.deepEqual(renderOut(null), []);
    assertA.deepEqual(renderOut({}), []);
    assertA.deepEqual(renderOut([null]), []);
    assertA.deepEqual(renderOut([{ attempt: 1, tiers: null }]), []);
    assertA.deepEqual(renderOut([{ attempt: 1, tiers: [null] }]), []);
    assertA.deepEqual(renderOut([{ attempt: 1, tiers: [{ stage: 'grep', toolCallLog: {} }] }]), []);
  });
}
