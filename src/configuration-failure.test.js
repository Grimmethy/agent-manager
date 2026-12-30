'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { isConfigurationFailure } = require('./configuration-failure.js');
const { writeHeartbeatFile } = require('./heartbeat.js');

const REPO = path.resolve(__dirname, '..');

test('matches the real error writeHeartbeatFile throws for an unapproved pass', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-fail-'));
  let thrown = null;
  try {
    writeHeartbeatFile(dir, 'worker-test', 'working', null, null, 'not-an-approved-pass', null);
  } catch (e) {
    thrown = e;
  }
  assert.ok(thrown, 'writeHeartbeatFile should throw for an unapproved currentPass');
  assert.equal(isConfigurationFailure(thrown.message), true);
  assert.equal(isConfigurationFailure(String(thrown)), true);
});

test('does not match a timeout or a connection-refused failure', () => {
  assert.equal(isConfigurationFailure('draft call timed out after 300000 ms'), false);
  assert.equal(isConfigurationFailure('connect ECONNREFUSED 127.0.0.1:11434'), false);
});

test('empty and non-string input is never a configuration failure', () => {
  assert.equal(isConfigurationFailure(), false);
  assert.equal(isConfigurationFailure(undefined, null, ''), false);
  assert.equal(isConfigurationFailure(42), false);
});

test('the unapproved-pass message is classified and an unrelated message is not', () => {
  assert.equal(isConfigurationFailure('writeHeartbeatFile: unapproved currentPass "plan-x"'), true);
  assert.equal(isConfigurationFailure('writeHeartbeatFile: something else went wrong'), false);
});

test('finds the message in any of several texts', () => {
  assert.equal(isConfigurationFailure('connect ECONNREFUSED', 'writeHeartbeatFile: unapproved currentPass "x"'), true);
});

// Runs the real inline decision block from scripts/local-worker.sh against a task file.
function runInlineDecision(draftResult, failureCount) {
  const src = fs.readFileSync(path.join(REPO, 'scripts', 'local-worker.sh'), 'utf8');
  const marker = `action="$(node -e '`;
  const start = src.indexOf(marker + '\n        const fs = require("fs");');
  assert.ok(start >= 0, 'inline decision block not found in scripts/local-worker.sh');
  const bodyStart = start + marker.length;
  const bodyEnd = src.indexOf(`\n      ' "$wpath"`, bodyStart);
  assert.ok(bodyEnd > bodyStart, 'end of inline decision block not found');
  const code = src.slice(bodyStart, bodyEnd);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-inline-'));
  const wpath = path.join(dir, 'task.json');
  fs.writeFileSync(wpath, JSON.stringify({ id: 'HUB-TEST', history: [] }));
  const action = execFileSync(process.execPath, ['-e', code, wpath, draftResult, failureCount, '3',
    path.join(REPO, 'src', 'infra-attribution.js'), 'worker-test', 'worker-test', dir],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  return { action, task: JSON.parse(fs.readFileSync(wpath, 'utf8')) };
}

test('inline decision blocks a configuration failure with its own label and does not requeue', () => {
  const { action, task } = runInlineDecision('writeHeartbeatFile: unapproved currentPass "x"', '1');
  assert.equal(action, 'block');
  assert.equal(task.blockedStage, 'draft');
  assert.ok(task.blockedReason.startsWith('configuration (needs a code fix):'), task.blockedReason);
  assert.equal(task.history.filter((h) => h.stage === 'requeued').length, 0);
});

test('inline decision still requeues a transient connection failure as before', () => {
  const { action, task } = runInlineDecision('connect ECONNREFUSED 127.0.0.1:11434', '1');
  assert.equal(action, 'requeue');
  assert.equal(task.blockedReason, undefined);
});
