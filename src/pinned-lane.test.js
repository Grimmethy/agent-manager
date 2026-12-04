'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const pl = require('./pinned-lane.js');
const gw = require('./gateway-control.js');
const { isSwitchedOff } = require('./worker-switch.js');

const LANE = 'worker-pintest';

// A world in a temp dir: a lanes registry with one cloud lane, a systemd user dir with one gateway unit, a FAKE `systemctl` that is a real
// executable on PATH (it records its arguments and keeps one file per active unit), the switch dir, the pins dir and a pipeline queue.
function world({ unit = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-lane-'));
  const d = (...p) => path.join(root, ...p);
  fs.mkdirSync(d('bin')); fs.mkdirSync(d('units')); fs.mkdirSync(d('state')); fs.mkdirSync(d('switch')); fs.mkdirSync(d('queue', 'pending'), { recursive: true });
  fs.mkdirSync(d('queue', 'drafting', LANE), { recursive: true });
  fs.mkdirSync(d('instances'), { recursive: true });
  fs.writeFileSync(d('lanes.json'), JSON.stringify([
    { gpu: 'pintest', ollamaUrl: 'http://127.0.0.1:7999', model: 'claude-haiku-5-5', provider: 'cloud' },
  ]));
  if (unit) fs.writeFileSync(d('units', 'cloud-providers-gw99.service'), '[Service]\nEnvironment=CLOUD_PROVIDERS_PORT=7999\n');
  fs.writeFileSync(d('bin', 'systemctl'), [
    '#!/bin/bash',
    'echo "$@" >> "$FAKE_LOG"',
    'verb=$2; unit=$3; st="$FAKE_STATE/$unit"',
    'case $verb in',
    '  start) if [ -f "$FAKE_FAIL_START" ]; then echo "start refused" >&2; exit 1; fi; : > "$st";;',
    '  stop) if [ -f "$FAKE_FAIL_STOP" ]; then echo "stop refused" >&2; exit 1; fi; echo inactive > "$st";;',
    '  is-active) if [ -f "$st" ] && [ "$(< "$st")" != inactive ]; then echo active; else echo inactive; exit 3; fi;;',
    'esac', '',
  ].join('\n'), { mode: 0o755 });
  const env = {
    HOME: '/nonexistent-home', PATH: `${d('bin')}:${process.env.PATH}`, AGENT_MANAGER_LANES_PATH: d('lanes.json'), AGENT_MANAGER_LOCAL_GPU: '3090',
    AGENT_MANAGER_SYSTEMD_USER_DIR: d('units'), AGENT_MANAGER_DISABLED_WORKERS_DIR: d('switch'), AGENT_MANAGER_PINNED_LANES_DIR: d('pins'),
    FAKE_LOG: d('systemctl.log'), FAKE_STATE: d('state'), FAKE_FAIL_START: d('fail-start'), FAKE_FAIL_STOP: d('fail-stop'),
  };
  fs.writeFileSync(path.join(d('switch'), LANE), '{}\n'); // the cloud lane starts OFF
  const task = (id, extra = {}) => { fs.writeFileSync(d('queue', 'pending', `${id}.json`), JSON.stringify({ id, title: id, history: [], ...extra })); return d('queue', 'pending', `${id}.json`); };
  const calls = () => (fs.existsSync(d('systemctl.log')) ? fs.readFileSync(d('systemctl.log'), 'utf8').trim().split('\n').filter(Boolean) : []);
  const active = () => fs.existsSync(d('state', 'cloud-providers-gw99.service')) && fs.readFileSync(d('state', 'cloud-providers-gw99.service'), 'utf8').trim() !== 'inactive';
  return { root, d, env, queueDir: d('queue'), task, calls, active, instancesDir: d('instances') };
}
const readTask = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

test('unpin clears stale record stamp when lane holds no pin', () => {
  const w = world();
  const p = w.task('t-stale', { pinnedWorker: LANE });
  // No pin record exists for this lane, but the task has a pinnedWorker stamp.
  assert.equal(pl.readPin(LANE, w.env), null);
  const result = pl.unpin('t-stale', LANE, { queueDir: w.queueDir, env: w.env, instancesDir: w.instancesDir });
  assert.equal(result.cleared, `stale record stamp on t-stale (lane ${LANE} held no pin)`);
  const t = readTask(p);
  assert.equal(t.pinnedWorker, undefined, 'stamp removed');
  const histFile = path.join(w.instancesDir, LANE, 'history.json');
  assert.ok(fs.existsSync(histFile), 'history file created');
  const events = JSON.parse(fs.readFileSync(histFile, 'utf8'));
  assert.ok(Array.isArray(events), 'history is an array');
  const hist = events.find((h) => h.detail && h.detail.includes('unpinned: stale record stamp'));
  assert.ok(hist, 'history row added');
  assert.match(hist.detail, /unpinned: stale record stamp \(lane worker-pintest held no pin\)/);
  assert.equal(isSwitchedOff(LANE, w.env), true, 'lane not switched on');
  assert.equal(pl.readPin(LANE, w.env), null, 'no pin record created');
});

test('unpin clears lane pin and switches lane off', () => {
  const w = world();
  const p = w.task('t-pin');
  pl.pinTaskToLane('t-pin', LANE, { env: w.env, queueDir: w.queueDir });
  assert.equal(isSwitchedOff(LANE, w.env), false, 'lane is on');
  assert.equal(w.active(), true, 'gateway is up');
  const result = pl.unpin('t-pin', LANE, { env: w.env, queueDir: w.queueDir });
  assert.equal(result.cleared, `lane ${LANE} pin cleared`);
  const t = readTask(p);
  assert.equal(t.pinnedWorker, undefined, 'stamp removed');
  assert.equal(isSwitchedOff(LANE, w.env), true, 'lane is off');
  assert.equal(w.active(), false, 'gateway is down');
  assert.equal(pl.readPin(LANE, w.env), null, 'pin record cleared');
});

test('unpin with unknown taskId returns error and changes nothing', () => {
  const w = world();
  w.task('t-known');
  const before = fs.readFileSync(w.d('queue', 'pending', 't-known.json'), 'utf8');
  let caught = null;
  try {
    pl.unpin('t-ghost', LANE, { queueDir: w.queueDir, env: w.env });
  } catch (e) {
    caught = e;
  }
  assert.ok(caught, 'threw');
  assert.match(caught.message, /not in queue\/pending\/|not in queue\/adhoc\/|not in queue\/review\//);
  assert.equal(fs.readFileSync(w.d('queue', 'pending', 't-known.json'), 'utf8'), before, 'known task unchanged');
  assert.equal(isSwitchedOff(LANE, w.env), true, 'lane still off');
});

test('mutation check: unpin does not affect other tasks or lanes', () => {
  const w = world();
  const p1 = w.task('t-a', { pinnedWorker: LANE });
  const p2 = w.task('t-b');
  // t-b has no stamp, lane has no pin.
  pl.unpin('t-a', LANE, { queueDir: w.queueDir, env: w.env, instancesDir: w.instancesDir });
  const tB = readTask(p2);
  assert.equal(tB.pinnedWorker, undefined, 't-b stamp untouched');
  assert.equal(tB.title, 't-b', 't-b content untouched');
  assert.equal(pl.readPin(LANE, w.env), null, 'no pin record');
  assert.equal(isSwitchedOff(LANE, w.env), true, 'lane still off');
});
