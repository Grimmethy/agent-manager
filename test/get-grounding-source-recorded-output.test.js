'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// CLI-level tests for the recorded tool/command output section of get-grounding-source.js.
// Runs the real script against fixture task JSON and checks the RECORDED TOOL/COMMAND OUTPUT
// header is present only when the task's draftAttempts toolCallLog carries output.

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');

const REPO_ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(REPO_ROOT, 'src', 'get-grounding-source.js');
const HEADER = '=== RECORDED TOOL/COMMAND OUTPUT';
const DISTINCTIVE = 'DISTINCTIVE_RECORDED_OUTPUT_9f3a';

function runWithTask(task) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-recorded-'));
  const taskPath = path.join(dir, 'task.json');
  fs.writeFileSync(taskPath, JSON.stringify(task));
  return execFileSync(process.execPath, [SCRIPT, taskPath], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      AGENT_MANAGER_REPO_ROOT: dir,
      AGENT_MANAGER_PIPELINE_DIR: dir,
    },
  });
}

test('CLI: includes RECORDED TOOL/COMMAND OUTPUT header when toolCallLog has stdout', () => {
  const task = {
    id: 'TEST-RECORDED-PRESENT',
    domain: 'adhoc',
    promptContext: '',
    draftAttempts: [{
      tiers: [{
        stage: 'grep',
        toolCallLog: [{
          tool: 'run_bash',
          args: { command: 'echo hello' },
          result: { exitCode: 0, stdout: DISTINCTIVE, stderr: '' },
        }],
      }],
    }],
  };
  const out = runWithTask(task);
  assert.ok(out.includes(HEADER), 'expected recorded output header in stdout');
  assert.ok(out.includes(DISTINCTIVE), 'expected distinctive stdout value in stdout');
});

test('CLI: omits RECORDED TOOL/COMMAND OUTPUT header when toolCallLog is empty', () => {
  const task = {
    id: 'TEST-RECORDED-ABSENT',
    domain: 'adhoc',
    promptContext: '',
    draftAttempts: [{
      tiers: [{ stage: 'grep', toolCallLog: [] }],
    }],
  };
  const out = runWithTask(task);
  assert.ok(!out.includes(HEADER), 'did not expect recorded output header in stdout');
});
