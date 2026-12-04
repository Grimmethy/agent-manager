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
  fs.mkdirSync(d('switch')); fs.writeFileSync(path.join(d('switch'), LANE), '{}\n'); // the cloud lane starts OFF
  const task = (id, extra = {}) => { fs.writeFileSync(d('queue', 'pending', `${id}.json`), JSON.stringify({ id, title: id, history: [], ...extra })); return d('queue', 'pending', `${id}.json`); };
  const calls = () => (fs.existsSync(d('systemctl.log')) ? fs.readFileSync(d('systemctl.log'), 'utf8').trim().split('\n').filter(Boolean) : []);
  const active = () => fs.existsSync(d('state', 'cloud-providers-gw99.service')) && fs.readFileSync(d('state', 'cloud-providers-gw99.service'), 'utf8').trim() !== 'inactive';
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
  const t8InReview = JSON.parse(fs.readFileSync(w.d('queue', 'drafting', LANE, 't8.json'), 'utf8'));
  delete t8InReview.pinnedWorker;
  fs.writeFileSync(w.d('queue', 'review', 't8.json'), JSON.stringify(t8InReview));
  fs.unlinkSync(w.d('queue', 'drafting', LANE, 't8.json')); // it left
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


test('project: a pin made with opts.project records that registered repo root', () => {
  const w = world();
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-proj-'));
  const otherRepo = path.join(other, 'repo'); fs.mkdirSync(otherRepo);
  const otherPipe = path.join(other, 'pipe');
  fs.mkdirSync(path.join(otherPipe, 'queue', 'pending'), { recursive: true });
  fs.writeFileSync(path.join(otherPipe, 'queue', 'pending', 'pr1.json'), JSON.stringify({ id: 'pr1', history: [] }));
  fs.writeFileSync(w.d('projects.json'), JSON.stringify([{ label: 'other', repoRoot: otherRepo, pipelineDir: otherPipe }]));
  const env = { ...w.env, AGENT_MANAGER_PROJECTS_PATH: w.d('projects.json') };
  pl.pinTaskToLane('pr1', LANE, { env, project: otherRepo, queueDir: w.queueDir });
  assert.equal(pl.readPin(LANE, env).project, otherRepo);
});

test('project: a pin made by queueDir alone records project null', () => {
  const w = world();
  w.task('pq1');
  pl.pinTaskToLane('pq1', LANE, { env: w.env, queueDir: w.queueDir });
  assert.equal(pl.readPin(LANE, w.env).project, null);
});

// ---- a pin on a task this node can never claim is refused (multi-node leases, src/node-affinity.js) ----
const dirState = (w) => JSON.stringify([w.calls(), fs.readdirSync(w.d('queue', 'pending')), fs.existsSync(w.d('pins')) ? fs.readdirSync(w.d('pins')) : []]);

test('a task leased to another node is refused with the reason and nothing changes: no pin record, no gateway call, task unstamped, lane still off', () => {
  const w = world();
  const p = w.task('t-leased', { leasedTo: 'grimm' });
  const before = dirState(w);
  const text = fs.readFileSync(p, 'utf8');
  assert.throws(() => pl.pinTaskToLane('t-leased', LANE, { env: w.env, queueDir: w.queueDir }), /is leased to node grimm, but worker-pintest runs on node wok and would never claim it/);
  assert.equal(dirState(w), before, 'no systemctl call, no pin file');
  assert.equal(fs.readFileSync(p, 'utf8'), text, 'the task file is byte for byte the same');
  assert.equal(isSwitchedOff(LANE, w.env), true);
});

test('the same leased task is pinned on the node it is leased to; an unleased task is refused on a node that is not the ledger owner', () => {
  const w = world();
  const p = w.task('t-lent', { leasedTo: 'grimm' });
  const onGrimm = { ...w.env, AGENT_MANAGER_NODE_ID: 'grimm' };
  const pin = pl.pinTaskToLane('t-lent', LANE, { env: onGrimm, queueDir: w.queueDir });
  assert.equal(pin.state, 'waiting');
  assert.equal(readTask(p).pinnedWorker, LANE);
  const w2 = world();
  w2.task('t-home');
  assert.throws(() => pl.pinTaskToLane('t-home', LANE, { env: { ...w2.env, AGENT_MANAGER_NODE_ID: 'grimm' }, queueDir: w2.queueDir }), /belongs to the ledger owner node, but worker-pintest runs on node grimm/);
  assert.equal(isSwitchedOff(LANE, w2.env), true);
});

test('the refusal agrees with the real picker: the picker offers a task leased to another node to nobody on this node, pin or no pin', () => {
  const nct = require('./next-claimable-task.js');
  const w = world();
  const p = w.task('t-skipped', { leasedTo: 'grimm', pinnedWorker: LANE });
  w.task('t-plain');
  const picked = nct.pickClaimableTasks(path.dirname(p), LANE);
  assert.deepEqual(picked.map((x) => (typeof x === 'string' ? x : x.name)), ['t-plain.json']);
});

// ---- taskPosition: every state outside pending/drafting counts as 'left' ----
// Uses a Node-based fake systemctl (like test/pinned-lane-adhoc.test.js) to avoid
// the "touch: command not found" issue with the bash-based one in this file's world().
function worldNode({ unit = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-lane-node-'));
  const d = (...p) => path.join(root, ...p);
  fs.mkdirSync(d('bin')); fs.mkdirSync(d('units')); fs.mkdirSync(d('state')); fs.mkdirSync(d('switch'));
  for (const sub of ['pending', 'adhoc', 'drafting', 'review', 'blocked', 'needs-clarification', 'done']) fs.mkdirSync(d('queue', sub), { recursive: true });
  fs.mkdirSync(d('queue', 'drafting', LANE), { recursive: true });
  fs.writeFileSync(d('lanes.json'), JSON.stringify([
    { gpu: 'pintest', ollamaUrl: 'http://127.0.0.1:7999', model: 'claude-haiku-5-5', provider: 'cloud' },
  ]));
  if (unit) fs.writeFileSync(d('units', 'cloud-providers-gw99.service'), '[Service]\nEnvironment=CLOUD_PROVIDERS_PORT=7999\n');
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
  fs.writeFileSync(path.join(d('switch'), LANE), '{}\n');
  const task = (id, extra = {}) => { fs.writeFileSync(d('queue', 'pending', `${id}.json`), JSON.stringify({ id, title: id, history: [], ...extra })); return d('queue', 'pending', `${id}.json`); };
  return { root, d, env, queueDir: d('queue'), task };
}

test('taskPosition returns "waiting" for a task in queue/review/ with pinnedWorker matching the lane, "left" otherwise', () => {
  const w = worldNode();
  const p = w.task('t-r');
  pl.pinTaskToLane('t-r', LANE, { env: w.env, queueDir: w.queueDir });
  const pin = pl.readPin(LANE, w.env);
  assert.equal(pl.taskPosition(pin), 'waiting');
  fs.renameSync(p, w.d('queue', 'review', 't-r.json'));
  assert.equal(pl.taskPosition(pin), 'waiting', 'review with pinnedWorker matching the lane is still waiting');
  const t = JSON.parse(fs.readFileSync(w.d('queue', 'review', 't-r.json'), 'utf8'));
  delete t.pinnedWorker;
  fs.writeFileSync(w.d('queue', 'review', 't-r.json'), JSON.stringify(t));
  assert.equal(pl.taskPosition(pin), 'left', 'review without pinnedWorker is left');
});

test('taskPosition returns "left" for a task in queue/blocked/', () => {
  const w = worldNode();
  const p = w.task('t-b');
  pl.pinTaskToLane('t-b', LANE, { env: w.env, queueDir: w.queueDir });
  const pin = pl.readPin(LANE, w.env);
  assert.equal(pl.taskPosition(pin), 'waiting');
  fs.renameSync(p, w.d('queue', 'blocked', 't-b.json'));
  assert.equal(pl.taskPosition(pin), 'left');
});

test('taskPosition returns "left" for a task in queue/needs-clarification/', () => {
  const w = worldNode();
  const p = w.task('t-n');
  pl.pinTaskToLane('t-n', LANE, { env: w.env, queueDir: w.queueDir });
  const pin = pl.readPin(LANE, w.env);
  assert.equal(pl.taskPosition(pin), 'waiting');
  fs.renameSync(p, w.d('queue', 'needs-clarification', 't-n.json'));
  assert.equal(pl.taskPosition(pin), 'left');
});

test('taskPosition returns "left" for a task in queue/adhoc/', () => {
  const w = worldNode();
  const p = w.task('t-a');
  pl.pinTaskToLane('t-a', LANE, { env: w.env, queueDir: w.queueDir });
  const pin = pl.readPin(LANE, w.env);
  assert.equal(pl.taskPosition(pin), 'waiting');
  fs.renameSync(p, w.d('queue', 'adhoc', 't-a.json'));
  assert.equal(pl.taskPosition(pin), 'left');
});

test('taskPosition returns "left" for a task in queue/done/', () => {
  const w = worldNode();
  const p = w.task('t-d');
  pl.pinTaskToLane('t-d', LANE, { env: w.env, queueDir: w.queueDir });
  const pin = pl.readPin(LANE, w.env);
  assert.equal(pl.taskPosition(pin), 'waiting');
  fs.renameSync(p, w.d('queue', 'done', 't-d.json'));
  assert.equal(pl.taskPosition(pin), 'left');
});
test('a task stamped for this node is pinned to the lane and the stamp is replaced; the history says so', () => {
  const w = world();
  const p = w.task('t-stamped', { leasedTo: 'grimm', pinnedWorker: 'grimm' });
  const pin = pl.pinTaskToLane('t-stamped', LANE, { env: { ...w.env, AGENT_MANAGER_NODE_ID: 'grimm' }, queueDir: w.queueDir });
  assert.equal(pin.state, 'waiting');
  const t = readTask(p);
  assert.equal(t.pinnedWorker, LANE);
  assert.match(t.history.at(-1).detail, /pinned to cloud lane worker-pintest .*; replaced the stamp for node grimm$/);
  assert.equal(isSwitchedOff(LANE, w.env), false);
});
test('a stamp for another node or another lane is still refused with the existing message and nothing changes', () => {
  const w = world();
  const stampedElsewhere = w.task('t-other-node', { pinnedWorker: 'grimm' });
  const stampedLane = w.task('t-other-lane', { leasedTo: 'grimm', pinnedWorker: 'worker-3090' });
  const before = dirState(w);
  const texts = [fs.readFileSync(stampedElsewhere, 'utf8'), fs.readFileSync(stampedLane, 'utf8')];
  assert.throws(() => pl.pinTaskToLane('t-other-node', LANE, { env: w.env, queueDir: w.queueDir }), /already pinned to grimm/);
  assert.throws(() => pl.pinTaskToLane('t-other-lane', LANE, { env: { ...w.env, AGENT_MANAGER_NODE_ID: 'grimm' }, queueDir: w.queueDir }), /already pinned to worker-3090/);
  assert.equal(dirState(w), before, 'no systemctl call, no pin file');
  assert.deepEqual([fs.readFileSync(stampedElsewhere, 'utf8'), fs.readFileSync(stampedLane, 'utf8')], texts);
  assert.equal(isSwitchedOff(LANE, w.env), true);
});

// ---- review-queue pin (HUB1164 · 1/3) ----

test('a task in queue/review/ pins with kind review and stamps pinnedWorker', () => {
  const w = world();
  fs.mkdirSync(w.d('queue', 'review'));
  fs.writeFileSync(w.d('queue', 'review', 'tr1.json'), JSON.stringify({ id: 'tr1', title: 'tr1', history: [], pinnedWorker: 'worker-3090', draftedBy: 'worker-other' }));
  const r = pl.pinTaskToLane('tr1', LANE, { env: w.env, queueDir: w.queueDir });
  assert.equal(r.kind, 'review');
  assert.equal(r.state, 'waiting');
  assert.equal(w.active(), true);
  assert.equal(isSwitchedOff(LANE, w.env), false);
  const pin = pl.readPin(LANE, w.env);
  assert.equal(pin.kind, 'review');
  const t = JSON.parse(fs.readFileSync(w.d('queue', 'review', 'tr1.json'), 'utf8'));
  assert.equal(t.pinnedWorker, LANE);
});

test('a pin whose lane was already on before the pin leaves the lane on and the gateway up after the task', () => {
  const w = world();
  const p = w.task('tw1');
  pl.pinTaskToLane('tw1', LANE, { env: w.env, queueDir: w.queueDir });
  assert.equal(pl.readPin(LANE, w.env).wasOnBeforePin, false, 'a pin from an off lane records it was off');
  const pin = { ...pl.readPin(LANE, w.env), wasOnBeforePin: true };
  fs.writeFileSync(path.join(w.d('pins'), `${LANE}.json`), JSON.stringify(pin));
  fs.unlinkSync(p); // the task left the lane
  const out = pl.settlePins({ env: w.env })[0];
  assert.equal(out.settled, true);
  assert.equal(out.laneOff, false);
  assert.equal(isSwitchedOff(LANE, w.env), false, 'the lane stays on');
  assert.equal(w.active(), true, 'the gateway stays up');
  assert.equal(w.calls().some((c) => / stop /.test(c)), false, 'no stop call for a lane that stays on');
  assert.equal(pl.readPin(LANE, w.env), null);
});

test('a review pin is refused when the lane drafted the task', () => {
  const w = world();
  fs.mkdirSync(w.d('queue', 'review'));
  fs.writeFileSync(w.d('queue', 'review', 'tr2.json'), JSON.stringify({ id: 'tr2', title: 'tr2', history: [], draftedBy: LANE }));
  let msg = '';
  try { pl.pinTaskToLane('tr2', LANE, { env: w.env, queueDir: w.queueDir }); } catch (e) { msg = e.message; }
  assert.match(msg, /drafted by/);
  assert.equal(isSwitchedOff(LANE, w.env), true);
  assert.equal(pl.readPin(LANE, w.env), null);
  assert.equal(fs.existsSync(w.d('queue', 'review', 'tr2.json')), true, 'the review file is unchanged');
});

test('a review pin reads waiting then left after the item leaves queue/review/', () => {
  const w = world();
  fs.mkdirSync(w.d('queue', 'review'));
  fs.writeFileSync(w.d('queue', 'review', 'tr3.json'), JSON.stringify({ id: 'tr3', title: 'tr3', history: [], pinnedWorker: 'worker-3090', draftedBy: 'worker-other' }));
  pl.pinTaskToLane('tr3', LANE, { env: w.env, queueDir: w.queueDir });
  const pin = pl.readPin(LANE, w.env);
  assert.equal(pl.taskPosition(pin), 'waiting');
  const t = JSON.parse(fs.readFileSync(w.d('queue', 'review', 'tr3.json'), 'utf8'));
  delete t.pinnedWorker;
  fs.writeFileSync(w.d('queue', 'review', 'tr3.json'), JSON.stringify(t));
  assert.equal(pl.taskPosition(pin), 'left');
  const settled = pl.settlePins({ env: w.env })[0];
  assert.equal(settled.settled, true);
  assert.equal(isSwitchedOff(LANE, w.env), true);
  assert.equal(pl.readPin(LANE, w.env), null);
});
