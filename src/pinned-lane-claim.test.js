'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const pl = require('./pinned-lane.js');
const nct = require('./next-claimable-task.js');
const gw = require('./gateway-control.js');
const { isSwitchedOff } = require('./worker-switch.js');

const LANE = 'worker-pintest';

// A world in a temp dir: same shape as pinned-lane.test.js's world() so the pin/claim
// setup is symmetric. It gives us a lanes.json with one cloud lane (worker-pintest) and one
// ollama lane (worker-plain), a FAKE systemctl on PATH, and a queue/pending/ ready to write.
function world() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-claim-'));
  const d = (...p) => path.join(root, ...p);
  fs.mkdirSync(d('bin')); fs.mkdirSync(d('units')); fs.mkdirSync(d('state')); fs.mkdirSync(d('queue', 'pending'), { recursive: true }); fs.mkdirSync(d('queue', 'drafting', LANE), { recursive: true });
  fs.writeFileSync(d('lanes.json'), JSON.stringify([
    { gpu: 'pintest', ollamaUrl: 'http://127.0.0.1:7999', model: 'claude-haiku-5-5', provider: 'cloud' },
    { gpu: 'plain', ollamaUrl: 'http://127.0.0.1:7998', model: 'qwen3:8b' },
  ]));
  fs.writeFileSync(d('units', 'cloud-providers-gw99.service'), '[Service]\nEnvironment=CLOUD_PROVIDERS_PORT=7999\n');
  fs.writeFileSync(d('units', 'cloud-providers-gw98.service'), '[Service]\nEnvironment=CLOUD_PROVIDERS_PORT=7000\n');
  fs.writeFileSync(d('bin', 'systemctl'), [
    '#!/bin/bash',
    'echo "$@" >> "$FAKE_LOG"',
    'verb=$2; unit=$3; st="$FAKE_STATE/$unit"',
    'case $verb in',
    '  start) if [ -f "$FAKE_FAIL_START" ]; then echo "start refused" >&2; exit 1; fi; touch "$st";;',
    '  stop) if [ -f "$FAKE_FAIL_STOP" ]; then echo "stop refused" >&2; exit 1; fi; rm -f "$st";;',
    '  is-active) if [ -f "$st" ]; then echo active; else echo inactive; exit 3; fi;;',
    'esac', '',
  ].join('\n'), { mode: 0o755 });
  const env = {
    HOME: '/nonexistent-home', PATH: `${d('bin')}:${process.env.PATH || '/usr/local/bin:/usr/bin:/bin'}`, AGENT_MANAGER_LANES_PATH: d('lanes.json'), AGENT_MANAGER_LOCAL_GPU: '3090',
    AGENT_MANAGER_SYSTEMD_USER_DIR: d('units'), AGENT_MANAGER_DISABLED_WORKERS_DIR: d('switch'), AGENT_MANAGER_PINNED_LANES_DIR: d('pins'),
    FAKE_LOG: d('systemctl.log'), FAKE_STATE: d('state'), FAKE_FAIL_START: d('fail-start'), FAKE_FAIL_STOP: d('fail-stop'),
  };
  fs.mkdirSync(d('switch')); fs.writeFileSync(path.join(d('switch'), LANE), '{}\n');
  const task = (id, extra = {}) => { fs.writeFileSync(d('queue', 'pending', `${id}.json`), JSON.stringify({ id, title: id, history: [], ...extra })); return d('queue', 'pending', `${id}.json`); };
  return { root, d, env, queueDir: d('queue'), task };
}
const readTask = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

test('pinnedLaneState returns the record when a pin exists and null when it does not', () => {
  const w = world();
  assert.equal(pl.pinnedLaneState(LANE, w.env), null, 'no pin yet');
  w.task('tp');
  pl.pinTaskToLane('tp', LANE, { env: w.env, queueDir: w.queueDir });
  const rec = pl.pinnedLaneState(LANE, w.env);
  assert.ok(rec, 'record returned');
  assert.equal(rec.taskId, 'tp');
  assert.equal(rec.laneId, LANE);
  assert.equal(rec.gatewayStartedByPin, true);
});

test('claim case 1: a pinned lane whose task has left settles the lane', () => {
  const w = world();
  w.task('tleft');
  pl.pinTaskToLane('tleft', LANE, { env: w.env, queueDir: w.queueDir });
  assert.equal(isSwitchedOff(LANE, w.env), false, 'lane is on while task waits');
  assert.equal(pl.taskPosition(pl.readPin(LANE, w.env)), 'waiting');
  // Move the task out of pending without going through the lane's drafting/ -- simulates
  // the operator archiving / hub-splitting / reviewing the task elsewhere.
  fs.mkdirSync(w.d('queue', 'review'));
  fs.renameSync(w.d('queue', 'pending', 'tleft.json'), w.d('queue', 'review', 'tleft.json'));
  assert.equal(pl.taskPosition(pl.readPin(LANE, w.env)), 'left');
  const out = pl.settlePins({ env: w.env });
  assert.deepEqual(out.map((o) => [o.settled, o.laneOff, o.gatewayStopped]), [[true, true, true]]);
  assert.equal(isSwitchedOff(LANE, w.env), true, 'lane goes off');
  assert.equal(pl.pinnedLaneState(LANE, w.env), null, 'record deleted');
});

test('claim case 2: a pinned lane never picks an unpinned premium task', () => {
  const w = world();
  // Pin task A to this lane.
  w.task('pin-a');
  pl.pinTaskToLane('pin-a', LANE, { env: w.env, queueDir: w.queueDir });
  // Drop an unpinned premium task into the same pending/ directory.
  w.task('premium-x', { premiumPriority: true });
  const pendingDir = w.d('queue', 'pending');
  // Exercise the real claim function from next-claimable-task.js, not just taskPosition.
  const ordered = nct.pickClaimableTasks(pendingDir, LANE, { env: w.env });
  assert.ok(Array.isArray(ordered), 'pickClaimableTasks returns an array');
  assert.equal(ordered[0], 'pin-a.json', `pin task wins the claim, got: ${JSON.stringify(ordered)}`);
  // A pinned lane never picks an unpinned premium task: it is ABSENT from the ordered list, so pin-a.json is the only entry.
  assert.equal(ordered.includes('premium-x.json'), false, `premium-x.json must be absent for a pinned lane, order: ${JSON.stringify(ordered)}`);
  assert.deepEqual(ordered, ['pin-a.json']);
});

test('a pinned lane never borrows another project\'s task: a task from another project is never in the pinned lane\'s claim list', () => {
  const w = world();
  w.task('pin-b');
  pl.pinTaskToLane('pin-b', LANE, { env: w.env, queueDir: w.queueDir });
  // A task that belongs to ANOTHER project (a premium borrow candidate) sits in this pending/ dir.
  w.task('borrowed-y', { project: '/other/repo', premiumPriority: true });
  const ordered = nct.pickClaimableTasks(w.d('queue', 'pending'), LANE, { env: w.env });
  assert.equal(ordered.includes('borrowed-y.json'), false, `a pinned lane must not take another project's task, order: ${JSON.stringify(ordered)}`);
  assert.deepEqual(ordered, ['pin-b.json']);
});

test('claim case 3: a continuation requeue keeps the pin so the lane does not settle early', () => {
  const w = world();
  w.task('tcont');
  pl.pinTaskToLane('tcont', LANE, { env: w.env, queueDir: w.queueDir });
  assert.equal(pl.taskPosition(pl.readPin(LANE, w.env)), 'waiting');
  // The lane claims the task: local-draft.js moves it into drafting/<lane>/.
  fs.renameSync(w.d('queue', 'pending', 'tcont.json'), w.d('queue', 'drafting', LANE, 'tcont.json'));
  assert.equal(pl.taskPosition(pl.readPin(LANE, w.env)), 'working');
  // A continuation requeue (e.g. the worker crashed and the task was requeued to pending).
  fs.renameSync(w.d('queue', 'drafting', LANE, 'tcont.json'), w.d('queue', 'pending', 'tcont.json'));
  // The stamp must survive the requeue so the lane keeps claiming only this task.
  const task = readTask(w.d('queue', 'pending', 'tcont.json'));
  assert.equal(task.pinnedWorker, LANE, `requeued task keeps pinnedWorker, got: ${task.pinnedWorker}`);
  assert.equal(pl.taskPosition(pl.readPin(LANE, w.env)), 'waiting');
  // settlePins must NOT settle: the pin is still waiting on a real task.
  const out = pl.settlePins({ env: w.env });
  assert.equal(out[0].settled, false, `pin survives a requeue, position=${out[0].position}`);
  assert.equal(out[0].position, 'waiting');
  assert.equal(isSwitchedOff(LANE, w.env), false, 'lane stays on while the task is back in pending');
});
