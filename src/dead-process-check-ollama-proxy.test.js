'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { deadProcessCheck, restartTargetFor } = require('./dead-process-check.js');

test('ollama-proxy has a restart rule that starts it through scripts/ollama-proxy.sh with its pid file', () => {
  const target = restartTargetFor('ollama-proxy');
  assert.ok(target, 'no restart target for ollama-proxy');
  assert.equal(target.script, 'ollama-proxy.sh');
  assert.equal(target.pidfileName, 'ollama-proxy.pid');
});

test('a dead ollama-proxy heartbeat yields a restart action carrying the ollama-proxy down alert text', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dead-process-check-test-'));
  const stale = new Date(Date.now() - 3600 * 1000).toISOString(); // an hour old: past STALE_HEARTBEAT_SECONDS
  fs.writeFileSync(path.join(dir, 'ollama-proxy.json'), JSON.stringify({
    instanceId: 'ollama-proxy', pid: 2147483646, status: 'ok', lastHeartbeat: stale, stateSince: stale,
  }));
  const cooldownPath = path.join(dir, '.watchdog-restart-cooldown.json');

  // dryRun: no cooldown write, no child kill; the action list is the whole result.
  const actions = await deadProcessCheck({ instancesDir: dir, cooldownPath, now: Date.now(), dryRun: true });
  const restart = actions.find((a) => a.instanceId === 'ollama-proxy');
  assert.ok(restart, 'no action for a dead ollama-proxy heartbeat');
  assert.equal(restart.action, 'restart');
  assert.equal(restart.script, 'ollama-proxy.sh');
  assert.match(restart.reason, /ollama-proxy down/);
});
