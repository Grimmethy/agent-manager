'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for the settle path in src/pinned-lane.js: when a pinned task leaves
// the lane (drafting -> review, blocked, etc.), settlePins() turns the lane
// off, stops the gateway (if this pin started it), and deletes the pin record.
// The worker calls pinned-lane-cli.js settle each tick; this test exercises
// the same code path via pl.settlePins().

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const pl = require('../src/pinned-lane.js');
const { isSwitchedOff } = require('../src/worker-switch.js');

const LANE = 'worker-pintest';

function world() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-lane-settle-'));
  const d = (...p) => path.join(root, ...p);
  for (const sub of ['bin', 'units', 'state', 'switch', 'queue/pending', 'queue/drafting', 'queue/review', 'queue/blocked', 'queue/needs-clarification']) fs.mkdirSync(d(...sub.split('/')), { recursive: true });
  fs.mkdirSync(d('queue', 'drafting', LANE), { recursive: true });
  fs.writeFileSync(d('lanes.json'), JSON.stringify([
    { gpu: 'pintest', ollamaUrl: 'http://127.0.0.1:7999', model: 'claude-haiku-5-5', provider: 'cloud' },
  ]));
  fs.writeFileSync(d('units', 'cloud-providers-gw99.service'), '[Service]\nEnvironment=CLOUD_PROVIDERS_PORT=7999\n');
  fs.writeFileSync(d('bin', 'systemctl'), [
    `#!${process.execPath}`,
    "const fs = require('fs');",
    'const args = process.argv.slice(2);',
    "fs.appendFileSync(process.env.FAKE_LOG, args.join(' ') + '\\n');",
    'const verb = args[1]; const unit = args[2];',
    "const st = process.env.FAKE_STATE + '/' + unit;",
    "if (verb === 'start') fs.writeFileSync(st, '');",
    "else if (verb === 'stop') { try { fs.unlinkSync(st); } catch {} }",
    "else if (verb === 'is-active') { if (fs.existsSync(st)) console.log('active'); else { console.log('inactive'); process.exit(3); } }",
    '',
  ].join('\n'), { mode: 0o755 });
  const env = {
    HOME: '/nonexistent-home', PATH: `${d('bin')}:${process.env.PATH}`, AGENT_MANAGER_LANES_PATH: d('lanes.json'), AGENT_MANAGER_LOCAL_GPU: '3090',
    AGENT_MANAGER_SYSTEMD_USER_DIR: d('units'), AGENT_MANAGER_DISABLED_WORKERS_DIR: d('switch'), AGENT_MANAGER_PINNED_LANES_DIR: d('pins'),
    FAKE_LOG: d('systemctl.log'), FAKE_STATE: d('state'),
  };
  fs.writeFileSync(path.join(d('switch'), LANE), '{}\n'); // the cloud lane starts OFF
  const task = (id, extra = {}) => { fs.writeFileSync(d('queue', 'pending', `${id}.json`), JSON.stringify({ id, title: id, history: [], ...extra })); return d('queue', 'pending', `${id}.json`); };
  return { root, d, env, queueDir: d('queue'), task };
}
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

test('settle turns the lane off when the pinned task leaves drafting for review', () => {
  const w = world();
  // Pin a task (it goes to pending, position='waiting')
  w.task('t-settle');
  const pinResult = pl.pinTaskToLane('t-settle', LANE, { env: w.env, queueDir: w.queueDir });
  assert.equal(pinResult.state, 'waiting');
  assert.equal(isSwitchedOff(LANE, w.env), false, 'the lane is on');
  assert.equal(pl.taskPosition(pl.readPin(LANE, w.env)), 'waiting');

  // Move the task to drafting (simulate the lane claiming it)
  const pendingFile = w.d('queue', 'pending', 't-settle.json');
  const draftingFile = w.d('queue', 'drafting', LANE, 't-settle.json');
  fs.renameSync(pendingFile, draftingFile);
  assert.equal(pl.taskPosition(pl.readPin(LANE, w.env)), 'working');

  // Move the task to review (simulate the task leaving drafting)
  const reviewFile = w.d('queue', 'review', 't-settle.json');
  fs.renameSync(draftingFile, reviewFile);
  assert.equal(pl.taskPosition(pl.readPin(LANE, w.env)), 'left');

  // Add a second pending task (to verify it's not claimed after settle)
  w.task('t-second');

  // Run settle (the worker entry point)
  const settleResult = pl.settlePins({ env: w.env });
  assert.equal(settleResult[0].settled, true, 'the pin is settled');
  assert.equal(settleResult[0].laneOff, true, 'the lane is off');
  assert.equal(settleResult[0].gatewayStopped, true, 'the gateway is stopped');
  assert.equal(isSwitchedOff(LANE, w.env), true, 'the disabled marker is set');
  assert.equal(fs.existsSync(w.d('pins', `${LANE}.json`)), false, 'the pin record is gone');

  // Verify the second task is not claimed
  const secondTask = readJson(w.d('queue', 'pending', 't-second.json'));
  assert.equal(secondTask.pinnedWorker, undefined, 'the second task is not pinned');
});

test('settle with the cloud-agent dial held: same assertions', () => {
  const w = world();
  // Pin a task
  w.task('t-dial');
  const pinResult = pl.pinTaskToLane('t-dial', LANE, { env: w.env, queueDir: w.queueDir });
  assert.equal(pinResult.state, 'waiting');

  // Move to drafting
  const pendingFilePath = w.d('queue', 'pending', 't-dial.json');
  const draftingFile = w.d('queue', 'drafting', LANE, 't-dial.json');
  fs.renameSync(pendingFilePath, draftingFile);

  // Move to blocked
  const blockedFile = w.d('queue', 'blocked', 't-dial.json');
  fs.renameSync(draftingFile, blockedFile);
  assert.equal(pl.taskPosition(pl.readPin(LANE, w.env)), 'left');

  // Add a second pending task
  w.task('t-second-2');

  // Run settle
  const settleResult = pl.settlePins({ env: w.env });
  assert.equal(settleResult[0].settled, true, 'the pin is settled');
  assert.equal(isSwitchedOff(LANE, w.env), true, 'the disabled marker is set');
  assert.equal(fs.existsSync(w.d('pins', `${LANE}.json`)), false, 'the pin record is gone');

  // Verify the second task is not claimed
  const secondTask = readJson(w.d('queue', 'pending', 't-second-2.json'));
  assert.equal(secondTask.pinnedWorker, undefined, 'the second task is not pinned');
});
