'use strict';

// Verifies that recorded tool output (commands, exit codes, stdout, stderr) reaches the
// grounding source that the fact-checker reads. Uses synthetic fixtures only.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { recordedToolOutputText } = require('./recorded-tool-output.js');
// get-grounding-source.js calls ensureRegistered() at load, which needs the consumer repo root.
process.env.AGENT_MANAGER_REPO_ROOT = process.env.AGENT_MANAGER_REPO_ROOT || path.resolve(__dirname, '..');
// Loading the module registers its built-in sources; the export surface is checked below.
const groundingModule = require('./get-grounding-source.js');

const REALISTIC_WORK_LOG = [
  {
    stage: 'implement',
    toolCallLog: [
      {
        tool: 'run_bash',
        args: { command: 'node --test src/recorded-tool-output.test.js' },
        result: { exitCode: 0, stdout: '# tests 4\n# pass 4\n# fail 0', stderr: '' },
      },
      {
        tool: 'run_bash',
        args: { command: 'grep -n "workLogEntries" src/get-grounding-source.js' },
        result: { exitCode: 1, stdout: '', stderr: 'grep: no match' },
      },
    ],
  },
];

test('recorded tool output section carries the recorded-output label', () => {
  const rendered = recordedToolOutputText(REALISTIC_WORK_LOG);
  assert.match(rendered, /=== recorded tool output ===/);
  assert.match(rendered, /--- stage: implement ---/);
});

test('commands from toolCallLog are rendered with a > prefix', () => {
  const rendered = recordedToolOutputText(REALISTIC_WORK_LOG);
  assert.match(rendered, /> node --test src\/recorded-tool-output\.test\.js/);
  assert.match(rendered, /> grep -n "workLogEntries" src\/get-grounding-source\.js/);
});

test('exit codes, stdout and stderr from each call reach the rendered text', () => {
  const rendered = recordedToolOutputText(REALISTIC_WORK_LOG);
  assert.match(rendered, /exit code: 0/);
  assert.match(rendered, /exit code: 1/);
  assert.match(rendered, /# pass 4/);
  assert.match(rendered, /stderr:\n {4}grep: no match/);
});

test('empty or malformed work-log input yields no section', () => {
  assert.equal(recordedToolOutputText([]), '');
  assert.equal(recordedToolOutputText(null), '');
  const noCalls = recordedToolOutputText([{ stage: 'x', toolCallLog: [] }]);
  assert.doesNotMatch(noCalls, /--- stage: x ---/);
});

test('get-grounding-source wires recordedToolOutputText and exports main', () => {
  assert.equal(typeof groundingModule.main, 'function');
  const src = fs.readFileSync(path.join(__dirname, 'get-grounding-source.js'), 'utf8');
  assert.match(src, /require\('\.\/recorded-tool-output\.js'\)/);
  assert.match(src, /recordedToolOutputText\(workLogEntries\)/);
});
