'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { deadProcessCheck, restartTargetFor } = require('./dead-process-check.js');
const { getLanes } = require('./lanes.js');

// A one-shot lane is defined (lanes.js lists it) before its own runner writes a heartbeat. On 2026-12-20 the watchdog started a second worker for it,
// without pin-only, and that worker claimed an unrelated task.
function world() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'one-shot-watchdog-'));
  const oneShot = path.join(dir, 'one-shot-lanes');
  const pidDir = path.join(dir, 'pids');
  fs.mkdirSync(oneShot); fs.mkdirSync(pidDir);
  const lanesPath = path.join(dir, '.lanes.json');
  fs.writeFileSync(lanesPath, '[]');
  fs.writeFileSync(path.join(oneShot, 'worker-once1.json'), JSON.stringify({ gpu: 'cloud', ollamaUrl: 'http://127.0.0.1:7999', model: 'claude-sonnet-5-5' }));
  const env = { AGENT_MANAGER_LOCAL_GPU: '3090', AGENT_MANAGER_LANES_PATH: lanesPath, AGENT_MANAGER_ONE_SHOT_DIR: oneShot };
  return { dir, pidDir, env };
}

test('the watchdog neither starts nor restarts a one-shot lane', async () => {
  const w = world();
  assert.ok(getLanes(w.env).some((l) => l.id === 'worker-once1' && l.oneShot), 'the fixture must define a one-shot lane');
  const audit = [];
  const actions = await deadProcessCheck({ instancesDir: w.dir, cooldownPath: path.join(w.dir, '.cooldown.json'), hotplug: { env: w.env, pidDir: w.pidDir, audit: (e) => audit.push(e) } });
  assert.deepEqual(audit.filter((e) => e.lane === 'worker-once1'), [], 'not even a skip line each tick');
  assert.deepEqual(actions.filter((a) => a.instanceId === 'worker-once1'), []);
  assert.equal(restartTargetFor('worker-once1', w.env), null);
});
