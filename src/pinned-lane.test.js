'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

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

// Escalation lanes (owner 2026-12-09): a pin with opts.model switches the lane's model for that one task and settle switches it back.
const { readWorkerModelOverrides } = require('./worker-model-override.js');

test('a pin with a model sets the lane override, keeps the one it replaced, and settle puts it back after the lane is off', () => {
  const w = world();
  const settings = w.d('dashboard-settings.json');
  fs.writeFileSync(settings, JSON.stringify({ workerModelOverrides: { [LANE]: 'claude-haiku-5-5', 'worker-other': 'm-other' } }));
  const env = { ...w.env, AGENT_MANAGER_SETTINGS_PATH: settings };
  const p = w.task('t-carry');
  const pin = pl.pinTaskToLane('t-carry', LANE, { env, queueDir: w.queueDir, model: 'claude-sonnet-5-5' });
  assert.deepEqual(pin.modelOverride, { model: 'claude-sonnet-5-5', previous: 'claude-haiku-5-5' });
  assert.deepEqual(pl.readPin(LANE, env).modelOverride, { model: 'claude-sonnet-5-5', previous: 'claude-haiku-5-5' });
  assert.equal(readWorkerModelOverrides(settings)[LANE], 'claude-sonnet-5-5');
  assert.match(readTask(p).history.at(-1).detail, /on claude-sonnet-5-5/);
  // still waiting: settle leaves the model alone
  pl.settlePins({ env });
  assert.equal(readWorkerModelOverrides(settings)[LANE], 'claude-sonnet-5-5');
  // the task left the lane: settle switches the lane off and the model back; other lanes are untouched
  fs.unlinkSync(p);
  const [r] = pl.settlePins({ env });
  assert.equal(r.settled, true);
  assert.equal(isSwitchedOff(LANE, env), true);
  assert.deepEqual(readWorkerModelOverrides(settings), { [LANE]: 'claude-haiku-5-5', 'worker-other': 'm-other' });
  assert.equal(pl.readPin(LANE, env), null);
});

test('a lane with no override before the carry has none after it; a pin without a model never writes the settings file', () => {
  const w = world();
  const settings = w.d('dashboard-settings.json');
  const env = { ...w.env, AGENT_MANAGER_SETTINGS_PATH: settings };
  const plain = w.task('t-plain');
  pl.pinTaskToLane('t-plain', LANE, { env, queueDir: w.queueDir });
  assert.equal(fs.existsSync(settings), false);
  fs.unlinkSync(plain);
  pl.settlePins({ env });
  const p = w.task('t-carry');
  pl.pinTaskToLane('t-carry', LANE, { env, queueDir: w.queueDir, model: 'claude-opus-5-5' });
  assert.deepEqual(readWorkerModelOverrides(settings), { [LANE]: 'claude-opus-5-5' });
  fs.unlinkSync(p);
  pl.settlePins({ env });
  assert.deepEqual(readWorkerModelOverrides(settings), {});
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, 'utf8')).workerModelOverrides, {}, 'the key is removed, not left empty');
});

test('a settings file that cannot be read refuses the pin and leaves the lane off; a switch-back that fails keeps the pin record for the next settle', () => {
  const w = world();
  const settings = w.d('dashboard-settings.json');
  const env = { ...w.env, AGENT_MANAGER_SETTINGS_PATH: settings };
  fs.writeFileSync(settings, '{not json');
  const p = w.task('t-carry');
  assert.throws(() => pl.pinTaskToLane('t-carry', LANE, { env, queueDir: w.queueDir, model: 'claude-sonnet-5-5' }), /could not switch worker-pintest to claude-sonnet-5-5: .*not readable JSON; the override is not changed; the lane stays off/);
  assert.equal(isSwitchedOff(LANE, env), true);
  assert.equal(pl.readPin(LANE, env), null);
  assert.equal(readTask(p).pinnedWorker, undefined);
  fs.writeFileSync(settings, '{}');
  pl.pinTaskToLane('t-carry', LANE, { env, queueDir: w.queueDir, model: 'claude-sonnet-5-5' });
  fs.unlinkSync(p);
  fs.writeFileSync(settings, '{broken');
  const [r] = pl.settlePins({ env });
  assert.equal(r.settled, false);
  assert.match(r.error, /model switch-back failed/);
  assert.equal(isSwitchedOff(LANE, env), true, 'the lane is off even though the model is not back yet');
  assert.ok(pl.readPin(LANE, env), 'the record stays for the next settle');
  fs.writeFileSync(settings, JSON.stringify({ workerModelOverrides: { [LANE]: 'claude-sonnet-5-5' } }));
  assert.equal(pl.settlePins({ env })[0].settled, true);
  assert.deepEqual(readWorkerModelOverrides(settings), {});
});

// Row 2154 of the 2026-12-14 friction run: unpin said gatewayStopped:true for a gateway the pin never started and never stopped.
test('unpin answers gatewayStopped false and does not stop a gateway that was already running before the pin', () => {
  const w = world();
  fs.writeFileSync(w.d('state', 'cloud-providers-gw99.service'), '');           // the owner left the gateway up
  assert.equal(w.active(), true);
  const p = w.task('t-up');
  const pin = pl.pinTaskToLane('t-up', LANE, { env: w.env, queueDir: w.queueDir });
  assert.equal(pin.gatewayStartedByPin, false);
  const result = pl.unpinLane(LANE, { env: w.env });
  assert.equal(result.settled, true);
  assert.equal(result.gatewayStopped, false, 'a gateway the pin did not start is not reported as stopped');
  assert.equal(result.laneOff, true);
  assert.equal(w.active(), true, 'the gateway is still running');
  assert.equal(w.calls().some((c) => /\bstop\b/.test(c)), false, 'no stop call was made');
  assert.equal(readTask(p).pinnedWorker, undefined);
});

test('settle answers gatewayStopped true only for a gateway the pin started', () => {
  const w = world();
  const p = w.task('t-own');
  pl.pinTaskToLane('t-own', LANE, { env: w.env, queueDir: w.queueDir });
  fs.unlinkSync(p);
  const [r] = pl.settlePins({ env: w.env });
  assert.equal(r.gatewayStopped, true);
  assert.equal(w.active(), false);
});

test('a failed model switch-back on a gateway the pin did not start still says gatewayStopped false', () => {
  const w = world();
  fs.writeFileSync(w.d('state', 'cloud-providers-gw99.service'), '');
  const settings = w.d('dashboard-settings.json');
  const env = { ...w.env, AGENT_MANAGER_SETTINGS_PATH: settings };
  fs.writeFileSync(settings, '{}');
  const p = w.task('t-up2');
  pl.pinTaskToLane('t-up2', LANE, { env, queueDir: w.queueDir, model: 'claude-sonnet-5-5' });
  fs.unlinkSync(p);
  fs.writeFileSync(settings, '{broken');
  const [r] = pl.settlePins({ env });
  assert.equal(r.settled, false);
  assert.match(r.error, /model switch-back failed/);
  assert.equal(r.gatewayStopped, false);
});

// assignRunningLane (assign-task route): a RUNNING lane gets a pin record only; four refusals; same-task re-assign succeeds.
test('assignRunningLane writes the pin record for a running lane and starts nothing', () => {
  const w = world();
  fs.rmSync(path.join(w.d('switch'), LANE));          // the lane is on
  w.task('t-run');
  const r = pl.assignRunningLane('t-run', LANE, { env: w.env, queueDir: w.queueDir });
  assert.equal(r.ok, true);
  const pin = pl.readPin(LANE, w.env);
  assert.equal(pin.taskId, 't-run');
  assert.equal(pin.wasOnBeforePin, true);
  assert.equal(pin.gatewayStartedByPin, false);
  assert.deepEqual(w.calls(), [], 'no systemctl call');
  assert.equal(isSwitchedOff(LANE, w.env), false);
});

test('assignRunningLane refuses an unknown lane', () => {
  const w = world();
  fs.rmSync(path.join(w.d('switch'), LANE));
  w.task('t-run');
  const r = pl.assignRunningLane('t-run', 'worker-nosuch', { env: w.env, queueDir: w.queueDir });
  assert.equal(r.ok, false);
  assert.match(r.reason, /unknown lane/);
  assert.equal(pl.readPin('worker-nosuch', w.env), null);
});

test('assignRunningLane refuses a switched-off lane', () => {
  const w = world();                                    // the switch file is present: the lane is off
  w.task('t-run');
  const r = pl.assignRunningLane('t-run', LANE, { env: w.env, queueDir: w.queueDir });
  assert.equal(r.ok, false);
  assert.match(r.reason, /switched off/);
  assert.equal(pl.readPin(LANE, w.env), null);
});

test('assignRunningLane refuses a script lane', () => {
  const w = world();
  fs.rmSync(path.join(w.d('switch'), LANE));
  fs.writeFileSync(w.d('lanes.json'), JSON.stringify([{ gpu: 'pintest', ollamaUrl: 'http://127.0.0.1:7999', model: 'x', provider: 'script' }]));
  w.task('t-run');
  const r = pl.assignRunningLane('t-run', LANE, { env: w.env, queueDir: w.queueDir });
  assert.equal(r.ok, false);
  assert.match(r.reason, /script lane|unknown lane/);
});

test('assignRunningLane refuses a lane already pinned to another task, and a task not in pending', () => {
  const w = world();
  fs.rmSync(path.join(w.d('switch'), LANE));
  w.task('t-a'); w.task('t-b');
  assert.equal(pl.assignRunningLane('t-a', LANE, { env: w.env, queueDir: w.queueDir }).ok, true);
  const second = pl.assignRunningLane('t-b', LANE, { env: w.env, queueDir: w.queueDir });
  assert.equal(second.ok, false);
  assert.match(second.reason, /already has a pin/);
  fs.rmSync(path.join(w.d('pins'), LANE + '.json'));
  const missing = pl.assignRunningLane('t-gone', LANE, { env: w.env, queueDir: w.queueDir });
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /not in queue\/pending/);
});

test('assignRunningLane accepts a repeat assignment of the same task to the same lane', () => {
  const w = world();
  fs.rmSync(path.join(w.d('switch'), LANE));
  w.task('t-run');
  assert.equal(pl.assignRunningLane('t-run', LANE, { env: w.env, queueDir: w.queueDir }).ok, true);
  assert.equal(pl.assignRunningLane('t-run', LANE, { env: w.env, queueDir: w.queueDir }).ok, true);
  assert.equal(pl.readPin(LANE, w.env).taskId, 't-run');
});

// Refusals thrown by pinTaskToLane carry err.refusal === true (the CLI maps it to exit 1); the message text is unchanged.
const refused = (fn, re) => assert.throws(fn, (e) => e.refusal === true && re.test(e.message));

test('pinTaskToLane marks each listed refusal with err.refusal and keeps its message', () => {
  // not a cloud lane
  let w = world();
  fs.writeFileSync(w.d('lanes.json'), JSON.stringify([{ gpu: 'pintest', ollamaUrl: 'http://127.0.0.1:7999', model: 'x', provider: 'ollama' }]));
  w.task('t-local');
  refused(() => pl.pinTaskToLane('t-local', LANE, { env: w.env, queueDir: w.queueDir }), /is not a cloud lane/);

  // lane already on (switch file removed)
  w = world();
  fs.rmSync(path.join(w.d('switch'), LANE));
  w.task('t-on');
  refused(() => pl.pinTaskToLane('t-on', LANE, { env: w.env, queueDir: w.queueDir }), /is already on/);

  // second pin (a pin record already names another task)
  w = world();
  fs.mkdirSync(w.d('pins'), { recursive: true });
  fs.writeFileSync(path.join(w.d('pins'), LANE + '.json'), JSON.stringify({ taskId: 't-other', laneId: LANE }));
  w.task('t-second');
  refused(() => pl.pinTaskToLane('t-second', LANE, { env: w.env, queueDir: w.queueDir }), /already has a pinned task/);

  // task not pending
  w = world();
  refused(() => pl.pinTaskToLane('t-missing', LANE, { env: w.env, queueDir: w.queueDir }), /is not in queue\/pending\//);

  // no gateway unit
  w = world({ unit: false });
  w.task('t-nounit');
  refused(() => pl.pinTaskToLane('t-nounit', LANE, { env: w.env, queueDir: w.queueDir }), /no cloud-providers gateway unit serves/);

  // unregistered project
  w = world();
  w.task('t-proj');
  refused(() => pl.pinTaskToLane('t-proj', LANE, { env: w.env, project: w.d('not-registered'), projectsPath: w.d('projects.json') }), /is not registered in projects\.json/);
});

test('pinTaskToLane leaves a usage error unmarked (no err.refusal)', () => {
  const w = world();
  assert.throws(() => pl.pinTaskToLane('bad id!', LANE, { env: w.env, queueDir: w.queueDir }), (e) => e.refusal !== true && /is not a task id/.test(e.message));
});
