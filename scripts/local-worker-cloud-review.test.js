'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// A cloud worker reviews before it drafts (cloud_take_review in scripts/agent-manager-common.sh, called from the local-worker.sh tick): an item in queue/review/ with no live claim
// is reviewed first, by ONE `review-runner.sh reviewer-<gpu> --once`; a review that is already claimed, no review at all, `reviews: false`, a non-cloud worker, a dial-off lane and a
// premium-only borrowed tick all go on to the normal draft path. Real --once ticks in a sandbox with a FAKE runner (AGENT_MANAGER_CLOUD_REVIEW_RUNNER) that logs its arguments and
// exits with a code from a file, so no model is ever called.
// Run: node --test scripts/local-worker-cloud-review.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'local-worker.sh');
const COMMON = path.join(__dirname, 'agent-manager-common.sh');

function sandbox({ lane = {}, runnerExit = 10 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-review-'));
  const mk = (...p) => { const d = path.join(root, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
  const A = mk('A'); mk('repoA'); mk('home'); mk('tmp');
  for (const d of ['pending', 'adhoc', 'drafting', 'review', 'blocked', 'done']) mk('A', 'queue', d);
  fs.writeFileSync(path.join(A, 'task-domains.json'), '{}');
  const projectsPath = path.join(root, 'projects.json');
  fs.writeFileSync(projectsPath, JSON.stringify([{ repoRoot: path.join(root, 'repoA'), pipelineDir: A, domainsPath: path.join(A, 'task-domains.json'), label: 'A' }]));
  const lanesPath = path.join(root, 'lanes.json');
  // One endpoint per lane: the registry refuses two lanes on one.
  fs.writeFileSync(lanesPath, JSON.stringify(['cloud', 'cloud2', 'cloud3'].map((gpu, i) => ({ gpu, ollamaUrl: `http://127.0.0.1:${9 - i}`, model: 'haiku', provider: 'cloud', preempt: 'never', ...(gpu === 'cloud3' ? lane : {}) }))));
  const runnerLog = path.join(root, 'runner.log');
  const exitFile = path.join(root, 'runner.exit');
  fs.writeFileSync(exitFile, String(runnerExit));
  const runner = path.join(root, 'fake-runner.sh');
  fs.writeFileSync(runner, `#!/bin/bash\necho "$* | OLLAMA_URL=\${OLLAMA_URL:-} LOCAL_MODEL=\${LOCAL_MODEL:-}" >> "${runnerLog}"\nexit "$(cat "${exitFile}")"\n`, { mode: 0o755 });
  const dialPath = path.join(root, 'state', 'cloud-dial.json');
  const env = {
    ...process.env,
    HOME: path.join(root, 'home'), TMPDIR: path.join(root, 'tmp'), TEMP_DIR: path.join(root, 'tmp'),
    OLLAMA_URL: 'http://127.0.0.1:9', MODEL_URL: 'http://127.0.0.1:9', LOCAL_MODEL: 'x',
    AGENT_MANAGER_LANES_PATH: lanesPath, AGENT_MANAGER_CLOUD_DIAL_PATH: dialPath, AGENT_MANAGER_LOCAL_GPU: 'testgpu',
    AGENT_MANAGER_CLOUD_REVIEW_RUNNER: runner, AGENT_MANAGER_DISABLED_WORKERS_DIR: path.join(root, 'switch'),
    AGENT_MANAGER_TASK_SOURCES: 'none-such', AGENT_MANAGER_PROJECTS_PATH: projectsPath, AGENT_MANAGER_POOL_STATE_PATH: path.join(root, 'pool-state.json'),
    ORC_TICK_SECS: '2', AGENT_MANAGER_ENDPOINT_PROBE: 'off', AGENT_MANAGER_POOL_BORROW: 'false',
    AGENT_MANAGER_REPO_ROOT: path.join(root, 'repoA'), AGENT_MANAGER_PIPELINE_DIR: A, AGENT_MANAGER_INSTANCES_DIR: path.join(A, 'instances'), AGENT_MANAGER_DOMAINS_PATH: path.join(A, 'task-domains.json'),
  };
  delete env.AGENT_MANAGER_INSTANCE_ID;
  const item = (name = 'r1.json') => fs.writeFileSync(path.join(A, 'queue', 'review', name), '{"id":"r1"}');
  const claim = (name, owner) => {
    const d = path.join(A, 'instances', 'review-claims', `${name}.d`); fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'owner'), owner);
  };
  const calls = () => (fs.existsSync(runnerLog) ? fs.readFileSync(runnerLog, 'utf8').trim().split('\n').filter(Boolean) : []);
  const tick = (id, extraEnv = {}) => {
    const r = spawnSync('bash', [SCRIPT, id, '--once'], { encoding: 'utf8', env: { ...env, ...extraEnv }, timeout: 120000 });
    let hb = {};
    try { hb = JSON.parse(fs.readFileSync(path.join(A, 'instances', `${id}.json`), 'utf8')); } catch (e) { /* none */ }
    return { status: r.status, stderr: r.stderr, hb };
  };
  return { root, A, env, item, claim, calls, tick, dialPath };
}

test('an unclaimed review is reviewed first: one runner call as reviewer-<gpu> --once under the lane env, the tick ends with exit 10 and a review heartbeat', () => {
  const s = sandbox();
  s.item();
  const t = s.tick('worker-cloud3');
  assert.equal(t.status, 10, t.stderr);
  const calls = s.calls();
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^reviewer-cloud3 --once \| OLLAMA_URL=http:\/\/127\.0\.0\.1:\d LOCAL_MODEL=/);
  assert.equal(t.hb.currentPass, 'review');
});

test('a review whose claim is held by a live pid is left alone and the worker goes on to its normal tick', () => {
  const s = sandbox();
  s.item();
  s.claim('r1.json', `${process.pid} reviewer`);
  const t = s.tick('worker-cloud3');
  assert.equal(t.status, 0, t.stderr);
  assert.equal(s.calls().length, 0);
});

test('a stale claim (dead pid) does not hide the review', () => {
  const s = sandbox();
  s.item();
  s.claim('r1.json', '2147483646 reviewer');
  assert.equal(s.tick('worker-cloud3').status, 10);
  assert.equal(s.calls().length, 1);
});

test('when the runner finds nothing to review (exit 0) the worker carries on to draft in the same tick', () => {
  const s = sandbox({ runnerExit: 0 });
  s.item();
  const t = s.tick('worker-cloud3');
  assert.equal(t.status, 0, t.stderr);
  assert.equal(s.calls().length, 1);
});

test('no review waiting: the runner is not called', () => {
  const s = sandbox();
  const t = s.tick('worker-cloud3');
  assert.equal(t.status, 0, t.stderr);
  assert.equal(s.calls().length, 0);
});

test('reviews:false on the lane never reviews', () => {
  const s = sandbox({ lane: { reviews: false } });
  s.item();
  const t = s.tick('worker-cloud3');
  assert.equal(t.status, 0, t.stderr);
  assert.equal(s.calls().length, 0);
});

test('a non-cloud worker never reviews', () => {
  const s = sandbox();
  s.item();
  const t = s.tick('worker-x');
  assert.equal(t.status, 0, t.stderr);
  assert.equal(s.calls().length, 0);
});

test('a lane the dial turned off does not review, and a premium-only borrowed tick does not review', () => {
  const s = sandbox();
  s.item();
  fs.mkdirSync(path.dirname(s.dialPath), { recursive: true });
  fs.writeFileSync(s.dialPath, JSON.stringify({ count: 0, mode: 'manual' }));
  assert.equal(s.tick('worker-cloud3').status, 0);
  assert.equal(s.calls().length, 0, 'dial off');
  fs.rmSync(s.dialPath);
  const t = s.tick('worker-cloud3', { AGENT_MANAGER_PREMIUM_ONLY_TICK: 'true' });
  assert.equal(t.status, 0, t.stderr);
  assert.equal(s.calls().length, 0, 'premium-only tick');
});

test('cloud_take_review spawns no node when queue/review/ holds no .json file, and exactly one when it does', () => {
  const s = sandbox({ runnerExit: 0 });
  const bin = path.join(s.root, 'bin'); fs.mkdirSync(bin);
  const log = path.join(s.root, 'node-calls.log');
  fs.writeFileSync(path.join(bin, 'node'), `#!/bin/bash\necho "$@" >> "${log}"\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
  const run = () => spawnSync('bash', ['-c', `source "${COMMON}"; PIPELINE_DIR="${s.A}"; QUEUE_DIR="${s.A}/queue"; INSTANCES_DIR="${s.A}/instances"; HEARTBEAT_MODEL=m; cloud_take_review worker-cloud3 && echo took || echo skipped`], { encoding: 'utf8', env: { ...s.env, PATH: `${bin}:${process.env.PATH}` } });
  const asks = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter((l) => /review-unclaimed\.js/.test(l)).length : 0);
  assert.equal(run().stdout.trim(), 'skipped');
  assert.equal(asks(), 0, 'empty review/: no node');
  s.item();
  const r = run();
  assert.equal(asks(), 1, 'one ask when a .json waits: ' + r.stderr);
  assert.equal(r.stdout.trim(), 'skipped', 'the fake runner exited 0, so nothing was reviewed');
});

test('a lane with a pin record does not review: it goes on to its pinned task; another lane still reviews', () => {
  const s = sandbox();
  s.item();
  const pins = path.join(s.root, 'pins');
  fs.mkdirSync(pins);
  fs.writeFileSync(path.join(pins, 'worker-cloud3.json'), '{"taskId":"t","laneId":"worker-cloud3"}');
  const t = s.tick('worker-cloud3', { AGENT_MANAGER_PINNED_LANES_DIR: pins });
  assert.equal(t.status, 0, t.stderr);
  assert.equal(s.calls().length, 0, 'the pinned lane did not call the review runner');
  const other = s.tick('worker-cloud2', { AGENT_MANAGER_PINNED_LANES_DIR: pins });
  assert.equal(other.status, 10, other.stderr);
  assert.equal(s.calls().length, 1);
  assert.match(s.calls()[0], /^reviewer-cloud2 --once/);
});

test('a pinned lane whose task has left settles itself on its next tick: the lane marker is written and the pin record removed; a task still waiting changes nothing', () => {
  const s = sandbox();
  const pins = path.join(s.root, 'pins');
  fs.mkdirSync(pins);
  const rec = (taskId) => fs.writeFileSync(path.join(pins, 'worker-cloud3.json'), JSON.stringify({ taskId, laneId: 'worker-cloud3', unit: 'cloud-providers-gw99.service', queueDir: path.join(s.A, 'queue'), gatewayStartedByPin: false }));
  fs.writeFileSync(path.join(s.A, 'queue', 'pending', 'tw.json'), JSON.stringify({ id: 'tw', pinnedWorker: 'worker-cloud3' }));
  rec('tw');
  s.tick('worker-cloud3', { AGENT_MANAGER_PINNED_LANES_DIR: pins });
  assert.equal(fs.existsSync(path.join(pins, 'worker-cloud3.json')), true, 'the task still waits: the pin stays');
  assert.equal(fs.existsSync(path.join(s.root, 'switch', 'worker-cloud3')), false, 'and the lane stays on');
  rec('gone');
  s.tick('worker-cloud3', { AGENT_MANAGER_PINNED_LANES_DIR: pins });
  assert.equal(fs.existsSync(path.join(pins, 'worker-cloud3.json')), false, 'the task left: the pin record is removed');
  assert.equal(fs.existsSync(path.join(s.root, 'switch', 'worker-cloud3')), true, 'and the lane is switched off');
});

// --- a NON-cloud lane does one review as a task, only behind AGENT_MANAGER_LANE_DOES_REVIEW === 'true' (merge reviewers into workers, FF-2/2a) ---
// The same sandbox and fake runner: lane_take_review calls `review-runner.sh reviewer-<gpu> --once` through AGENT_MANAGER_LANE_REVIEW_RUNNER, so no model is ever called.
function laneTick(s, id, value) {
  const extra = { AGENT_MANAGER_LANE_REVIEW_RUNNER: s.env.AGENT_MANAGER_CLOUD_REVIEW_RUNNER };
  if (value !== undefined) extra.AGENT_MANAGER_LANE_DOES_REVIEW = value;
  return s.tick(id, extra);
}

test('lane review: with the switch exactly "true" a non-cloud lane reviews one unclaimed item first, as reviewer-<gpu> --once, and the tick ends with exit 10', () => {
  const s = sandbox();
  s.item();
  const t = laneTick(s, 'worker-testgpu', 'true');
  assert.equal(t.status, 10, t.stderr);
  const calls = s.calls();
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^reviewer-testgpu --once \|/);
  assert.equal(t.hb.currentPass, 'review');
});

test('lane review: switch unset, "false", "TRUE", "1" or empty never starts a review from a non-cloud lane', () => {
  for (const v of [undefined, 'false', 'TRUE', '1', '']) {
    const s = sandbox();
    s.item();
    const t = laneTick(s, 'worker-testgpu', v);
    assert.equal(t.status, 0, `value ${JSON.stringify(v)}: ${t.stderr}`);
    assert.equal(s.calls().length, 0, `value ${JSON.stringify(v)}`);
  }
});

test('lane review: a review held by a live claim, or no review at all, is not reviewed again and the lane goes on', () => {
  const s = sandbox();
  s.item();
  s.claim('r1.json', String(process.pid));
  const t = laneTick(s, 'worker-testgpu', 'true');
  assert.equal(t.status, 0, t.stderr);
  assert.equal(s.calls().length, 0);
  const none = sandbox();
  assert.equal(laneTick(none, 'worker-testgpu', 'true').status, 0);
  assert.equal(none.calls().length, 0);
});

test('lane review: a lane id that is not a worker-<gpu> lane never reviews, and a cloud lane still reviews through its own path (one call, not two)', () => {
  const s = sandbox();
  s.item();
  assert.equal(laneTick(s, 'reviewer-x', 'true').status, 0);
  assert.equal(s.calls().length, 0);
  const c = sandbox();
  c.item();
  const t = laneTick(c, 'worker-cloud3', 'true');
  assert.equal(t.status, 10, t.stderr);
  assert.equal(c.calls().length, 1);
  assert.match(c.calls()[0], /^reviewer-cloud3 --once/);
});

test('lane review: when the runner finds nothing to review (exit 0) the lane carries on to its normal tick, and a pinned cloud lane does not fall into the lane path', () => {
  const s = sandbox({ runnerExit: 0 });
  s.item();
  const t = laneTick(s, 'worker-testgpu', 'true');
  assert.equal(t.status, 0, t.stderr);
  assert.equal(s.calls().length, 1, 'the runner was asked once and found nothing');
  const p = sandbox();
  p.item();
  const pins = path.join(p.root, 'pins');
  fs.mkdirSync(pins);
  fs.writeFileSync(path.join(pins, 'worker-cloud3.json'), '{"taskId":"t","laneId":"worker-cloud3"}');
  const pt = p.tick('worker-cloud3', { AGENT_MANAGER_PINNED_LANES_DIR: pins, AGENT_MANAGER_LANE_DOES_REVIEW: 'true', AGENT_MANAGER_LANE_REVIEW_RUNNER: p.env.AGENT_MANAGER_CLOUD_REVIEW_RUNNER });
  assert.equal(pt.status, 0, pt.stderr);
  assert.equal(p.calls().length, 0, 'a pinned cloud lane reviews nothing, with the switch on too');
});

// --- a free cloud lane reviews a waiting CRITICAL item of another registered project before it drafts (critical list: src/critical-state.js) ---
function critSandbox() {
  const s = sandbox();
  const B = path.join(s.root, 'B');
  for (const d of ['pending', 'adhoc', 'drafting', 'review', 'blocked', 'done']) fs.mkdirSync(path.join(B, 'queue', d), { recursive: true });
  fs.mkdirSync(path.join(s.root, 'repoB'), { recursive: true });
  fs.writeFileSync(path.join(B, 'task-domains.json'), '{}');
  fs.writeFileSync(s.env.AGENT_MANAGER_PROJECTS_PATH, JSON.stringify([
    { repoRoot: path.join(s.root, 'repoA'), pipelineDir: s.A, domainsPath: path.join(s.A, 'task-domains.json'), label: 'A' },
    { repoRoot: path.join(s.root, 'repoB'), pipelineDir: B, domainsPath: path.join(B, 'task-domains.json'), label: 'B' },
  ]));
  fs.mkdirSync(path.join(s.A, 'instances'), { recursive: true });
  const item = { type: 'feature', id: 'feat-crit', setAt: '2026-12-22T00:00:00Z', setBy: 'operator-ui' };
  fs.writeFileSync(path.join(s.A, 'instances', 'critical-state.json'), JSON.stringify({ ...item, items: [item] }));
  const log = path.join(s.root, 'crit-runner.log');
  const runner = path.join(s.root, 'crit-runner.sh');
  fs.writeFileSync(runner, `#!/bin/bash\necho "$* | PIPE=\${AGENT_MANAGER_PIPELINE_DIR:-}" >> "${log}"\nexit 10\n`, { mode: 0o755 });
  const put = (id, body = {}) => fs.writeFileSync(path.join(B, 'queue', 'review', `${id}.json`), JSON.stringify({ id, ...body }));
  const tick = (extra = {}) => s.tick('worker-cloud3', { AGENT_MANAGER_CLOUD_REVIEW_RUNNER: runner, ...extra });
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []);
  return { s, B, put, tick, calls };
}

test('critical cross-project: a free cloud lane reviews a critical item of another project, in that project', () => {
  const c = critSandbox();
  c.put('crit1', { featureSlug: 'feat-crit' });
  const t = c.tick();
  assert.equal(t.status, 10, t.stderr);
  assert.equal(c.calls().length, 1);
  assert.match(c.calls()[0], /^reviewer-cloud3 --once \| PIPE=.*\/B$/);
});

test('critical cross-project: a non-critical item of another project is left alone', () => {
  const c = critSandbox();
  c.put('other1');
  const t = c.tick();
  assert.equal(t.status, 0, t.stderr);
  assert.equal(c.calls().length, 0);
});

test('critical cross-project: an item another reviewer has claimed is skipped', () => {
  const c = critSandbox();
  c.put('crit1', { featureSlug: 'feat-crit' });
  const d = path.join(c.s.A, 'instances', 'review-claims', 'crit1.json.d');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'owner'), `${process.pid} reviewer`);
  const t = c.tick();
  assert.equal(t.status, 0, t.stderr);
  assert.equal(c.calls().length, 0);
});

test('critical cross-project: a lane pinned to a draft does only that draft', () => {
  const c = critSandbox();
  c.put('crit1', { featureSlug: 'feat-crit' });
  const pins = path.join(c.s.root, 'pins');
  fs.mkdirSync(pins);
  fs.writeFileSync(path.join(pins, 'worker-cloud3.json'), '{"taskId":"t","laneId":"worker-cloud3"}');
  const t = c.tick({ AGENT_MANAGER_PINNED_LANES_DIR: pins });
  assert.equal(t.status, 0, t.stderr);
  assert.equal(c.calls().length, 0);
});

// node_review_tick (scripts/agent-manager-common.sh): the drafts waiting in queue/node-review/ on a node. A fake src/node-review-run.js logs its arguments.
function nodeReviewCalls(id, env = {}, { waiting = true, pinned = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-review-tick-'));
  for (const d of ['queue/node-review', 'src', 'pins']) fs.mkdirSync(path.join(root, d), { recursive: true });
  if (waiting) fs.writeFileSync(path.join(root, 'queue/node-review/a.json'), '{}');
  if (pinned) fs.writeFileSync(path.join(root, 'pins', `${id}.json`), '{}');
  fs.writeFileSync(path.join(root, 'src/node-review-run.js'), 'console.error("stderr line"); require("fs").appendFileSync(process.env.CALLS, process.argv.slice(2).join(" ") + "\\n"); process.exit(1);');
  const calls = path.join(root, 'calls');
  const log = path.join(root, 'lane.log');
  const script = `set -u; source "${COMMON}"; write_heartbeat_file() { echo "heartbeat $1 $2 $5" >> "$CALLS"; }; node_review_tick ${id}; echo "rc=$?"`;
  const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', timeout: 60000, env: { PATH: process.env.PATH, HOME: root, CALLS: calls, LOG_FILE: log, PIPELINE_DIR: root, PACKAGE_SRC_DIR: path.join(root, 'src'), AGENT_MANAGER_PINNED_LANES_DIR: path.join(root, 'pins'), AGENT_MANAGER_NODE_REVIEWS: 'shadow', ...env } });
  assert.equal(r.stdout, 'rc=0\n', r.stderr);   // a failing run never fails the tick
  if (!fs.existsSync(calls)) return [];
  assert.match(fs.readFileSync(log, 'utf8'), /stderr line/);
  return fs.readFileSync(calls, 'utf8').trim().split('\n').map((l) => l.replace(root, 'PIPE'));
}

test('node review: a cloud lane that may review writes a review heartbeat and reviews; every other lane only hands on', () => {
  assert.deepEqual(nodeReviewCalls('worker-cloud2'), ['heartbeat worker-cloud2 working review', 'PIPE']);
  assert.deepEqual(nodeReviewCalls('worker-cloud', { AGENT_MANAGER_NODE_REVIEWS: 'on' }).length, 2);
  assert.deepEqual(nodeReviewCalls('worker-3090'), ['PIPE --hand-on']);
  assert.deepEqual(nodeReviewCalls('worker-cloud2', { LANE_RULES_CLOUD_REVIEWS: 'false' }), ['PIPE --hand-on']);
});

test('node review: nothing is started with the switch off, with no draft waiting, or in a tick that exists for one task', () => {
  for (const value of ['', 'off', 'yes']) assert.deepEqual(nodeReviewCalls('worker-cloud2', { AGENT_MANAGER_NODE_REVIEWS: value }), [], value);
  assert.deepEqual(nodeReviewCalls('worker-cloud2', {}, { waiting: false }), []);
  assert.deepEqual(nodeReviewCalls('worker-cloud2', {}, { pinned: true }), []);
  assert.deepEqual(nodeReviewCalls('worker-cloud2', { AGENT_MANAGER_DISPATCH_TASK_ID: 't' }), []);
  assert.deepEqual(nodeReviewCalls('worker-cloud2', { LOCAL_WORKER_PIN_ONLY: '1' }), []);
});

test('node review: a real tick moves a waiting draft on only with the switch on, and a premium-only tick leaves it', () => {
  const s = sandbox();
  const box = (name) => path.join(s.A, 'queue', name, 'n1.json');
  fs.mkdirSync(path.dirname(box('node-review')));
  fs.writeFileSync(box('node-review'), '{"id":"n1"}');
  const off = s.tick('worker-cloud3');
  assert.deepEqual([off.status, fs.existsSync(box('node-review'))], [0, true], off.stderr);
  s.tick('worker-cloud3', { AGENT_MANAGER_NODE_REVIEWS: 'on', AGENT_MANAGER_PREMIUM_ONLY_TICK: 'true' });
  assert.equal(fs.existsSync(box('node-review')), true);
  const on = s.tick('worker-cloud3', { AGENT_MANAGER_NODE_REVIEWS: 'on' });
  assert.deepEqual([on.status, fs.existsSync(box('node-review')), fs.existsSync(box('node-outbox'))], [0, false, true], on.stderr);
});
