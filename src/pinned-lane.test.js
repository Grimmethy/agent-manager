'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const pl = require('./pinned-lane.js');
const gw = require('./gateway-control.js');
const { isSwitchedOff } = require('./worker-switch.js');

const CLI = path.join(__dirname, 'pinned-lane-cli.js');
const LANE = 'worker-pintest';

// A world in a temp dir: a lanes registry with one cloud lane and one ollama lane, a systemd user dir with one gateway unit, a FAKE `systemctl` that is a real
// executable on PATH (it records its arguments and keeps one file per active unit), the switch dir, the pins dir and a pipeline queue.
function world({ unit = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-lane-'));
  const d = (...p) => path.join(root, ...p);
  fs.mkdirSync(d('bin')); fs.mkdirSync(d('units')); fs.mkdirSync(d('state')); fs.mkdirSync(d('queue', 'pending'), { recursive: true }); fs.mkdirSync(d('queue', 'drafting', LANE), { recursive: true });
  fs.writeFileSync(d('lanes.json'), JSON.stringify([
    { gpu: 'pintest', ollamaUrl: 'http://127.0.0.1:7999', model: 'claude-haiku-5-5', provider: 'cloud' },
    { gpu: 'plain', ollamaUrl: 'http://127.0.0.1:7998', model: 'qwen3:8b' },
  ]));
  if (unit) fs.writeFileSync(d('units', 'cloud-providers-gw99.service'), '[Service]\nEnvironment=CLOUD_PROVIDERS_PORT=7999\n');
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
    HOME: '/nonexistent-home', PATH: `${d('bin')}:${process.env.PATH}`, AGENT_MANAGER_LANES_PATH: d('lanes.json'), AGENT_MANAGER_LOCAL_GPU: '3090',
    AGENT_MANAGER_SYSTEMD_USER_DIR: d('units'), AGENT_MANAGER_DISABLED_WORKERS_DIR: d('switch'), AGENT_MANAGER_PINNED_LANES_DIR: d('pins'),
    FAKE_LOG: d('systemctl.log'), FAKE_STATE: d('state'), FAKE_FAIL_START: d('fail-start'), FAKE_FAIL_STOP: d('fail-stop'),
  };
  fs.mkdirSync(d('switch')); fs.writeFileSync(path.join(d('switch'), LANE), '{}\n'); // the cloud lane starts OFF
  const task = (id, extra = {}) => { fs.writeFileSync(d('queue', 'pending', `${id}.json`), JSON.stringify({ id, title: id, history: [], ...extra })); return d('queue', 'pending', `${id}.json`); };
  const calls = () => (fs.existsSync(d('systemctl.log')) ? fs.readFileSync(d('systemctl.log'), 'utf8').trim().split('\n').filter(Boolean) : []);
  const active = () => fs.existsSync(d('state', 'cloud-providers-gw99.service'));
  return { root, d, env, queueDir: d('queue'), task, calls, active };
}
const readTask = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

test('gatewayUnitFor finds the unit by the lane port and says null when none serves it', () => {
  const w = world();
  assert.equal(gw.gatewayUnitFor({ ollamaUrl: 'http://127.0.0.1:7999' }, w.env), 'cloud-providers-gw99.service');
  assert.equal(gw.gatewayUnitFor({ ollamaUrl: 'http://127.0.0.1:7123' }, w.env), null);
  assert.equal(gw.gatewayUnitFor({ ollamaUrl: 'not a url' }, w.env), null);
});

test('a pin switches the lane on LAST: gateway up, task stamped, record written, then the lane marker lifted', () => {
  const w = world();
  const p = w.task('t1');
  assert.equal(isSwitchedOff(LANE, w.env), true);
  const r = pl.pinTaskToLane('t1', LANE, { env: w.env, queueDir: w.queueDir });
  assert.equal(r.unit, 'cloud-providers-gw99.service');
  assert.equal(isSwitchedOff(LANE, w.env), false, 'the lane is on');
  assert.equal(w.active(), true, 'the gateway is up');
  assert.deepEqual(w.calls().slice(0, 3), ['--user is-active cloud-providers-gw99.service', '--user start cloud-providers-gw99.service', '--user is-active cloud-providers-gw99.service']);
  const t = readTask(p);
  assert.equal(t.pinnedWorker, LANE);
  assert.match(t.history.at(-1).detail, /pinned to cloud lane worker-pintest/);
  assert.equal(pl.readPin(LANE, w.env).taskId, 't1');
  assert.equal(pl.taskPosition(pl.readPin(LANE, w.env)), 'waiting');
});

test('a pin through the real CLI process does the same and prints one JSON line', () => {
  const w = world();
  w.task('t2');
  const out = spawnSync(process.execPath, [CLI, 'pin', 't2', LANE, '--pipeline-dir', w.root], { env: w.env, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.equal(JSON.parse(out.stdout).state, 'waiting');
  assert.equal(w.active(), true);
  assert.equal(isSwitchedOff(LANE, w.env), false);
  const st = JSON.parse(spawnSync(process.execPath, [CLI, 'status'], { env: w.env, encoding: 'utf8' }).stdout);
  assert.equal(st.pins[0].position, 'waiting');
  const bad = spawnSync(process.execPath, [CLI, 'pin', 'nope', LANE, '--pipeline-dir', w.root], { env: w.env, encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(JSON.parse(bad.stdout).error, /already on/);
});

test('refused pins change nothing: not a cloud lane, lane already on, task not pending (no invented task), second pin, task pinned elsewhere, no gateway unit', () => {
  const w = world();
  w.task('t3');
  const before = () => JSON.stringify([w.calls(), fs.readdirSync(w.d('queue', 'pending')), fs.existsSync(w.d('pins')) ? fs.readdirSync(w.d('pins')) : []]);
  const s0 = before();
  assert.throws(() => pl.pinTaskToLane('t3', 'worker-plain', { env: w.env, queueDir: w.queueDir }), /not a cloud lane/);
  assert.throws(() => pl.pinTaskToLane('ghost', LANE, { env: w.env, queueDir: w.queueDir }), /not in queue\/pending/);
  assert.equal(fs.existsSync(w.d('queue', 'pending', 'ghost.json')), false, 'no phantom task file');
  w.task('t4', { pinnedWorker: 'worker-3090' });
  assert.throws(() => pl.pinTaskToLane('t4', LANE, { env: w.env, queueDir: w.queueDir }), /already pinned to worker-3090/);
  fs.unlinkSync(w.d('queue', 'pending', 't4.json'));
  assert.equal(before(), s0, 'nothing changed by the refusals');
  assert.equal(isSwitchedOff(LANE, w.env), true);
  pl.pinTaskToLane('t3', LANE, { env: w.env, queueDir: w.queueDir });
  w.task('t5');
  assert.throws(() => pl.pinTaskToLane('t5', LANE, { env: w.env, queueDir: w.queueDir }), /already on/);
  const w2 = world({ unit: false });
  w2.task('t6');
  assert.throws(() => pl.pinTaskToLane('t6', LANE, { env: w2.env, queueDir: w2.queueDir }), /no cloud-providers gateway unit/);
  assert.equal(isSwitchedOff(LANE, w2.env), true);
});

test('a gateway that will not start leaves the lane OFF, no pin record and the task unstamped', () => {
  const w = world();
  const p = w.task('t7');
  fs.writeFileSync(w.d('fail-start'), '');
  assert.throws(() => pl.pinTaskToLane('t7', LANE, { env: w.env, queueDir: w.queueDir }), /did not start: start refused; the lane stays off/);
  assert.equal(isSwitchedOff(LANE, w.env), true);
  assert.equal(pl.readPin(LANE, w.env), null);
  assert.equal(readTask(p).pinnedWorker, undefined);
});

test('settle keeps the lane on while the task waits or works, and turns it OFF (marker, then gateway, then record) once the task has left', () => {
  const w = world();
  const p = w.task('t8');
  pl.pinTaskToLane('t8', LANE, { env: w.env, queueDir: w.queueDir });
  assert.equal(pl.settlePins({ env: w.env })[0].settled, false);      // waiting
  fs.renameSync(p, w.d('queue', 'drafting', LANE, 't8.json'));          // the lane claimed it
  assert.equal(pl.settlePins({ env: w.env })[0].position, 'working');
  assert.equal(isSwitchedOff(LANE, w.env), false);
  assert.equal(w.active(), true);
  fs.mkdirSync(w.d('queue', 'review'));
  fs.renameSync(w.d('queue', 'drafting', LANE, 't8.json'), w.d('queue', 'review', 't8.json')); // it left
  const out = pl.settlePins({ env: w.env });
  assert.deepEqual(out.map((o) => [o.settled, o.laneOff, o.gatewayStopped]), [[true, true, true]]);
  assert.equal(isSwitchedOff(LANE, w.env), true, 'the lane is off again');
  assert.equal(w.active(), false, 'the gateway is down');
  assert.equal(pl.readPin(LANE, w.env), null);
  assert.equal(pl.settlePins({ env: w.env }).length, 0, 'nothing left to settle');
});

test('a gateway that will not stop: the lane is already off, the record stays, and the next settle finishes it', () => {
  const w = world();
  w.task('t9');
  pl.pinTaskToLane('t9', LANE, { env: w.env, queueDir: w.queueDir });
  fs.unlinkSync(w.d('queue', 'pending', 't9.json'));                    // the task left (archived)
  fs.writeFileSync(w.d('fail-stop'), '');
  const r = pl.settlePins({ env: w.env })[0];
  assert.equal(r.settled, false); assert.equal(r.laneOff, true); assert.equal(r.gatewayStopped, false);
  assert.equal(isSwitchedOff(LANE, w.env), true);
  assert.equal(pl.readPin(LANE, w.env).taskId, 't9');
  fs.unlinkSync(w.d('fail-stop'));
  assert.equal(pl.settlePins({ env: w.env })[0].settled, true);
  assert.equal(w.active(), false);
  assert.equal(pl.readPin(LANE, w.env), null);
});

test('unpin of a waiting task clears the stamp and settles at once; the real CLI settle does the same for a task that left', () => {
  const w = world();
  const p = w.task('t10');
  pl.pinTaskToLane('t10', LANE, { env: w.env, queueDir: w.queueDir });
  const r = pl.unpinLane(LANE, { env: w.env });
  assert.equal(r.settled, true);
  assert.equal(readTask(p).pinnedWorker, undefined);
  assert.equal(isSwitchedOff(LANE, w.env), true);
  assert.equal(w.active(), false);
  w.task('t11');
  pl.pinTaskToLane('t11', LANE, { env: w.env, queueDir: w.queueDir });
  fs.unlinkSync(w.d('queue', 'pending', 't11.json'));
  const out = JSON.parse(spawnSync(process.execPath, [CLI, 'settle'], { env: w.env, encoding: 'utf8' }).stdout);
  assert.equal(out.settled[0].settled, true);
  assert.equal(isSwitchedOff(LANE, w.env), true);
  assert.equal(w.active(), false);
});

test('a gateway that was already running before the pin is left running; the lane goes back off', () => {
  const w = world();
  fs.writeFileSync(w.d('state', 'cloud-providers-gw99.service'), '');      // the owner left this gateway up
  w.task('t12');
  pl.pinTaskToLane('t12', LANE, { env: w.env, queueDir: w.queueDir });
  assert.equal(pl.readPin(LANE, w.env).gatewayStartedByPin, false);
  assert.equal(w.calls().some((c) => / start /.test(c)), false, 'no start call for a gateway that already runs');
  fs.unlinkSync(w.d('queue', 'pending', 't12.json'));
  assert.equal(pl.settlePins({ env: w.env })[0].settled, true);
  assert.equal(isSwitchedOff(LANE, w.env), true);
  assert.equal(w.calls().some((c) => / stop /.test(c)), false, 'no stop call for a gateway this pin did not start');
  assert.equal(w.active(), true);
});

test('project: a pending task of a registered non-active project is pinned there, and the pin records that pipelineDir', () => {
  const w = world();
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-other-'));
  const otherRepo = path.join(other, 'repo'); fs.mkdirSync(otherRepo);
  const otherPipe = path.join(other, 'pipe');
  fs.mkdirSync(path.join(otherPipe, 'queue', 'pending'), { recursive: true });
  fs.writeFileSync(path.join(otherPipe, 'queue', 'pending', 'p1.json'), JSON.stringify({ id: 'p1', history: [] }));
  fs.writeFileSync(w.d('projects.json'), JSON.stringify([{ label: 'other', repoRoot: otherRepo, pipelineDir: otherPipe }]));
  const env = { ...w.env, AGENT_MANAGER_PROJECTS_PATH: w.d('projects.json') };
  pl.pinTaskToLane('p1', LANE, { env, project: otherRepo, queueDir: w.queueDir });
  const pin = pl.readPin(LANE, env);
  assert.equal(pin.pipelineDir, otherPipe);
  assert.equal(readTask(path.join(otherPipe, 'queue', 'pending', 'p1.json')).pinnedWorker, LANE);
  assert.equal(fs.existsSync(w.d('queue', 'pending', 'p1.json')), false, 'the active queue is untouched');
  assert.equal(pl.taskPosition(pin), 'waiting');
});

test('project: an unregistered project is refused with the reason, and nothing changes', () => {
  const w = world();
  w.task('u1');
  fs.writeFileSync(w.d('projects.json'), '[]');
  const env = { ...w.env, AGENT_MANAGER_PROJECTS_PATH: w.d('projects.json') };
  let msg = '';
  try { pl.pinTaskToLane('u1', LANE, { env, project: '/no/such/repo', queueDir: w.queueDir }); } catch (e) { msg = e.message; }
  assert.match(msg, /not registered/);
assert.ok(msg.includes('/no/such/repo'));
  assert.equal(isSwitchedOff(LANE, env), true);
  assert.equal(pl.readPin(LANE, env), null);
});

test('pinned hub piece (seq 1) is claimed before three arch-import-* tasks', () => {
  const nct = require('./next-claimable-task.js');
  const w = world();
  fs.mkdirSync(w.d('pins'), { recursive: true });
  // Create a stacked hub piece (seq 1) with a HUB####-NN hubId
  const hubPiece = {
    id: 'hub-piece-001',
    title: 'Hub Piece 1',
    hubId: 'HUB0001-01',
    history: [],
  };
  fs.writeFileSync(w.d('queue', 'pending', 'hub-piece-001.json'), JSON.stringify(hubPiece));
  // Create three arch-import-* tasks
  for (let i = 1; i <= 3; i++) {
    w.task(`arch-import-${i}`);
  }
  // Manually create a pin record (bypass gateway start)
  const pin = {
    taskId: 'hub-piece-001',
    laneId: LANE,
    unit: 'cloud-providers-gw99.service',
    queueDir: w.queueDir,
    pipelineDir: w.d('queue', '..'),
    gatewayStartedByPin: false,
    pinnedAt: new Date().toISOString(),
    status: 'waiting',
  };
  fs.writeFileSync(w.d('pins', `${LANE}.json`), JSON.stringify(pin));
  // Stamp pinnedWorker on the task
  const taskPath = w.d('queue', 'pending', 'hub-piece-001.json');
  const task = JSON.parse(fs.readFileSync(taskPath, 'utf8'));
  task.pinnedWorker = LANE;
  fs.writeFileSync(taskPath, JSON.stringify(task));
  // Verify the pin is waiting
  assert.equal(pl.isPinWaiting(LANE, { env: w.env }), true);
  // Claim tasks -- the pinned hub piece should be first
  const claimed = nct.pickClaimableTasks(w.d('queue', 'pending'), LANE, { env: w.env });
  assert.ok(claimed.length > 0, 'should claim at least one task');
  // The first claimed task should be the pinned hub piece
  const first = claimed[0];
  const firstId = first.name || first.id;
  assert.equal(firstId, 'hub-piece-001', `expected hub-piece-001 first, got ${firstId}`);
});

test('pinned piece with unmet dependsOn shows blocked status with reason', () => {
  const nct = require('./next-claimable-task.js');
  const w = world();
  fs.mkdirSync(w.d('pins'), { recursive: true });
  // Create a task with dependsOn on an unmerged piece
  const blockedTask = {
    id: 'blocked-task-001',
    title: 'Blocked Task',
    dependsOn: ['unmerged-piece-xyz'],
    history: [],
  };
  fs.writeFileSync(w.d('queue', 'pending', 'blocked-task-001.json'), JSON.stringify(blockedTask));
  // Manually create a pin record (bypass gateway start)
  const pin = {
    taskId: 'blocked-task-001',
    laneId: LANE,
    unit: 'cloud-providers-gw99.service',
    queueDir: w.queueDir,
    pipelineDir: w.d('queue', '..'),
    gatewayStartedByPin: false,
    pinnedAt: new Date().toISOString(),
    status: 'waiting',
  };
  fs.writeFileSync(w.d('pins', `${LANE}.json`), JSON.stringify(pin));
  // Stamp pinnedWorker on the task
  const taskPath = w.d('queue', 'pending', 'blocked-task-001.json');
  const task = JSON.parse(fs.readFileSync(taskPath, 'utf8'));
  task.pinnedWorker = LANE;
  fs.writeFileSync(taskPath, JSON.stringify(task));
  // Verify the pin is initially waiting
  assert.equal(pl.isPinWaiting(LANE, w.env), true);
  // Claim tasks -- the blocked task should not be claimed
  const claimed = nct.pickClaimableTasks(w.d('queue', 'pending'), LANE, w.env);
  const claimedIds = claimed.map((c) => c.name || c.id);
  assert.ok(!claimedIds.includes('blocked-task-001'), 'blocked task should not be claimed');
  // Verify the pin is now blocked with reason
  const updatedPin = pl.readPin(LANE, w.env);
  assert.ok(updatedPin, 'pin record should exist');
  assert.equal(updatedPin.status, 'blocked', `expected status 'blocked', got '${updatedPin.status}'`);
  assert.equal(updatedPin.reason, 'dependsOn-unmerged', `expected reason 'dependsOn-unmerged', got '${updatedPin.reason}'`);
  assert.ok(updatedPin.blockedAt, 'blockedAt timestamp should be set');
});
