'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// CLI-level tests for the allowed-exit-alias line in get-grounding-source.js.
// Runs the real script against fixture task JSON and checks the ALLOWED EXIT ALIASES line
// is present even when draftAttempts is empty (the first-draft case), and lists only the
// aliases the recorded output can emit.

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');

const REPO_ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(REPO_ROOT, 'src', 'get-grounding-source.js');
const ALIAS_LINE_PREFIX = 'ALLOWED EXIT ALIASES: ';

function runWithTask(task) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-aliases-'));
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

test('CLI: with empty draftAttempts the grounding text contains the allowed-alias line set to none', () => {
  const task = {
    id: 'TEST-ALIASES-EMPTY',
    domain: 'adhoc',
    promptContext: '',
    draftAttempts: [],
  };
  const out = runWithTask(task);
  assert.ok(out.includes(ALIAS_LINE_PREFIX + 'none'), 'expected "ALLOWED EXIT ALIASES: none" in stdout');
});

test('CLI: allowed-alias line lists only the alias the recorded output can emit', () => {
  const task = {
    id: 'TEST-ALIASES-PRESENT',
    domain: 'adhoc',
    promptContext: '',
    draftAttempts: [{
      tiers: [{
        stage: 'grep',
        toolCallLog: [{
          tool: 'run_bash',
          args: { command: 'grep -r foo .' },
          result: { exitCode: 0, stdout: '', stderr: '' },
        }],
      }],
    }],
  };
  const out = runWithTask(task);
  assert.ok(out.includes(ALIAS_LINE_PREFIX + 'GREP_EXIT=0'), 'expected "ALLOWED EXIT ALIASES: GREP_EXIT=0" in stdout');
  assert.ok(!out.includes('RUN_BASH_EXIT'), 'tool name must not be used as the alias when the stage yields one');
});
