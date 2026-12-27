'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// FF-12: a lane works its dispatch entry in THAT ENTRY'S OWN project (dispatch_claim_tick in scripts/local-worker.sh, src/dispatch-tick.js).
// Run for real in a sandbox like scripts/local-worker-borrow.test.js: two throwaway registered projects (A = the lane's home, B = another
// registered project, NOT in the pool), a private HOME, a private lanes file, a temp dispatch queue (AGENT_MANAGER_DISPATCH_QUEUE: never the
// live ~/.local/state queue) and an Ollama URL that refuses connections, so nothing touches a model.
// Run: node --test scripts/local-worker-dispatch.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { guardLane } = require('./test-lane-guard.js');

const SCRIPT = path.join(__dirname, 'local-worker.sh');
// An idle lane waits for a pending/adhoc change (scripts/wake-common.sh, 120 s fallback); the FF-13 tests need several ticks in a row.
const NO_IDLE_WAIT = { AGENT_MANAGER_LANE_WAKE: 'off' };

function sandbox({ lane = { gpu: 'x', ollamaUrl: 'http://127.0.0.1:9', model: 'x' } } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-dispatch-'));
  const mk = (...p) => { const d = path.join(root, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
  const A = mk('A'); const B = mk('B'); mk('repoA'); mk('repoB'); mk('home'); mk('state');
  for (const d of ['pending', 'adhoc', 'drafting', 'review', 'blocked', 'done']) { mk('A', 'queue', d); mk('B', 'queue', d); }
  fs.writeFileSync(path.join(A, 'task-domains.json'), '{}');
  fs.writeFileSync(path.join(B, 'task-domains.json'), '{}');
  const projectsPath = path.join(root, 'projects.json');
  fs.writeFileSync(projectsPath, JSON.stringify([
    { repoRoot: path.join(root, 'repoA'), pipelineDir: A, domainsPath: path.join(A, 'task-domains.json'), label: 'A' },
    { repoRoot: path.join(root, 'repoB'), pipelineDir: B, domainsPath: path.join(B, 'task-domains.json'), label: 'B' },
  ]));
  const lanesPath = path.join(root, 'lanes.json');
  fs.writeFileSync(lanesPath, JSON.stringify(lane ? [lane] : []));
  const queueFile = path.join(root, 'state', 'dispatch-queue.json');
  // The real host's memory pressure must not pause the sandbox lane (every test here timed out on a tight host, 2026-12-25).
  const marker = path.join(root, 'state', 'mem-pressure.json');
  fs.writeFileSync(marker, JSON.stringify({ state: 'ok', seq: 1, at: new Date().toISOString() }));
  const env = {
    ...process.env,
    HOME: path.join(root, 'home'),
    OLLAMA_URL: 'http://127.0.0.1:9', MODEL_URL: 'http://127.0.0.1:9', LOCAL_MODEL: 'x',
    AGENT_MANAGER_TASK_SOURCES: 'none-such',
    AGENT_MANAGER_PROJECTS_PATH: projectsPath,
    AGENT_MANAGER_POOL_STATE_PATH: path.join(root, 'pool-state.json'),
    AGENT_MANAGER_LANES_PATH: lanesPath,
    AGENT_MANAGER_LOCAL_GPU: 'sandboxhost',
    AGENT_MANAGER_DISPATCH_QUEUE: queueFile,
    AGENT_MANAGER_PREMIUM_REACH: 'false',
    AGENT_MANAGER_POOL_BORROW: 'false',
    ORC_TICK_SECS: '2',
    AGENT_MANAGER_ENDPOINT_PROBE: 'off',
    AGENT_MANAGER_MEM_PRESSURE_MARKER: marker,
  };
  const homeEnv = { ...env, AGENT_MANAGER_REPO_ROOT: path.join(root, 'repoA'), AGENT_MANAGER_PIPELINE_DIR: A, AGENT_MANAGER_DOMAINS_PATH: path.join(A, 'task-domains.json') };
  return { root, A, B, env, homeEnv, queueFile, repoB: path.join(root, 'repoB'), repoA: path.join(root, 'repoA') };
}

function task(dir, id) {
  fs.writeFileSync(path.join(dir, 'queue', 'pending', `${id}.json`), JSON.stringify({ id, domain: 'default', source: 'trouble_log', title: id, promptContext: {} }));
}

function entry(taskId, project) {
  return { id: crypto.randomUUID(), taskId, project, laneTypes: ['ornith', 'haiku'], size: 'normal', reason: 'test' };
}

const waitFor = async (fn, ms = 60000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 250)); }
  return null;
};

function startLane(sb, extraEnv = {}) {
  const logPath = path.join(sb.root, 'lane.log');
  const fd = fs.openSync(logPath, 'a');
  const child = guardLane(spawn('bash', [SCRIPT, 'worker-x'], { detached: true, stdio: ['ignore', fd, fd], env: { ...sb.homeEnv, ...extraEnv } }));
  fs.closeSync(fd);
  return { child, log: () => { try { return fs.readFileSync(logPath, 'utf8'); } catch { return ''; } } };
}

function stop(child) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } }

test('a lane takes a dispatch entry for ANOTHER project and claims that task in that project, not at home', async () => {
  const sb = sandbox();
  task(sb.B, 'far-task');
  task(sb.A, 'home-task');
  fs.writeFileSync(sb.queueFile, JSON.stringify([entry('far-task', sb.repoB)]));
  const lane = startLane(sb);
  try {
    const seen = await waitFor(() => /claiming far-task\.json/.test(lane.log()));
    assert.ok(seen, `the dispatched task was claimed; log:\n${lane.log()}`);
    assert.match(lane.log(), /dispatch queue: working far-task in its own project .*\/B/);
    assert.match(lane.log(), /dispatch queue: claiming far-task in its own project .*\/B/);
    assert.ok(!fs.existsSync(path.join(sb.B, 'queue', 'pending', 'far-task.json')), 'far-task left B/pending: claimed in B');
    assert.ok(await waitFor(() => /claiming home-task\.json/.test(lane.log())), `the home task is claimed later; log:\n${lane.log()}`);
    const before = lane.log().indexOf('claiming far-task.json');
    const home = lane.log().indexOf('claiming home-task.json');
    assert.ok(home > before, 'the dispatched task went first, before the home claim');
    assert.match(lane.log().slice(before, home), /tick at/, 'a worked dispatch entry ends the tick: the home claim comes in a later tick');
  } finally { stop(lane.child); }
});

test('an entry for the lane\'s OWN project is worked at home (registeredProjects leaves the active project out; it is not "unregistered")', async () => {
  const sb = sandbox();
  task(sb.A, 'aaa-home-other');
  task(sb.A, 'zzz-home-wanted');
  fs.writeFileSync(sb.queueFile, JSON.stringify([entry('zzz-home-wanted', sb.repoA)]));
  const lane = startLane(sb);
  try {
    assert.ok(await waitFor(() => /claiming zzz-home-wanted\.json/.test(lane.log())), lane.log());
    assert.match(lane.log(), /dispatch queue: working zzz-home-wanted in its own project .*\/A /);
    assert.doesNotMatch(lane.log(), /names no registered project/);
    const first = lane.log().indexOf('claiming zzz-home-wanted.json');
    const other = lane.log().indexOf('claiming aaa-home-other.json');
    assert.ok(other === -1 || other > first, 'the dispatched home task went before the older home task');
  } finally { stop(lane.child); }
});

test('the old fallback is gone: an entry whose task is not waiting in its project is released, not held, and the lane goes on with its home work', async () => {
  const sb = sandbox();
  task(sb.A, 'home-task');
  fs.writeFileSync(sb.queueFile, JSON.stringify([entry('ghost-task', sb.repoB)])); // no such task in B
  const lane = startLane(sb);
  try {
    const released = await waitFor(() => /ghost-task is not waiting in .* \(already taken or gone\) -- released/.test(lane.log()) && /claiming home-task\.json/.test(lane.log()));
    assert.ok(released, `log:\n${lane.log()}`);
    assert.doesNotMatch(lane.log(), /not among claimable items; using existing order/);
    const q = JSON.parse(fs.readFileSync(sb.queueFile, 'utf8'));
    assert.equal(q[0].claimedBy, undefined, 'the entry is not held by a lane that is not working it');
  } finally { stop(lane.child); }
});

test('an entry this lane cannot claim in its project is released at once, passed over for the skip window, and the next entry is worked in the same tick', async () => {
  const sb = sandbox();
  // B's task is pinned to another lane: next-claimable-task.js will not offer it to worker-x, so it stays in B/pending.
  fs.writeFileSync(path.join(sb.B, 'queue', 'pending', 'blocked-task.json'), JSON.stringify({ id: 'blocked-task', domain: 'default', source: 'trouble_log', title: 't', promptContext: {}, pinnedWorker: 'worker-other' }));
  task(sb.B, 'second-task');
  fs.writeFileSync(sb.queueFile, JSON.stringify([entry('blocked-task', sb.repoB), entry('second-task', sb.repoB)]));
  const lane = startLane(sb);
  try {
    const ok = await waitFor(() => /blocked-task is not claimable by this lane in .* \(queue\/pending\) -- released/.test(lane.log()) && /claiming second-task\.json/.test(lane.log()));
    assert.ok(ok, `the stuck entry was released and the NEXT entry was worked; log:\n${lane.log()}`);
    const q = JSON.parse(fs.readFileSync(sb.queueFile, 'utf8'));
    const stuck = q.find((e) => e.taskId === 'blocked-task');
    assert.equal(stuck.claimedBy, undefined);
    const tries = (lane.log().match(/blocked-task is not claimable by this lane/g) || []).length;
    assert.equal(tries, 1, 'passed over inside the skip window, not retried every tick');
    assert.doesNotMatch(lane.log(), /working blocked-task/, 'no tick is spent on an entry this lane cannot claim');
  } finally { stop(lane.child); }
});

test('the dispatched --once tick claims ONLY the dispatched task, never another task of that project', () => {
  const sb = sandbox();
  task(sb.B, 'aaa-other'); // sorts first by name and age
  task(sb.B, 'zzz-wanted');
  const r = spawnSync('bash', [SCRIPT, 'worker-x', '--once'], {
    encoding: 'utf8', timeout: 120000,
    env: { ...sb.env, AGENT_MANAGER_REPO_ROOT: sb.repoB, AGENT_MANAGER_PIPELINE_DIR: sb.B, AGENT_MANAGER_DOMAINS_PATH: path.join(sb.B, 'task-domains.json'), AGENT_MANAGER_INSTANCES_DIR: path.join(sb.A, 'instances'), AGENT_MANAGER_DISPATCH_TASK_ID: 'zzz-wanted' },
  });
  const out = r.stdout + r.stderr;
  assert.match(out, /claiming zzz-wanted\.json/);
  assert.doesNotMatch(out, /claiming aaa-other\.json/);
  assert.ok(fs.existsSync(path.join(sb.B, 'queue', 'pending', 'aaa-other.json')), 'the other task is untouched');
});

test('the dispatched --once tick claims nothing when its task is not claimable there', () => {
  const sb = sandbox();
  task(sb.B, 'aaa-other');
  const r = spawnSync('bash', [SCRIPT, 'worker-x', '--once'], {
    encoding: 'utf8', timeout: 120000,
    env: { ...sb.env, AGENT_MANAGER_REPO_ROOT: sb.repoB, AGENT_MANAGER_PIPELINE_DIR: sb.B, AGENT_MANAGER_DOMAINS_PATH: path.join(sb.B, 'task-domains.json'), AGENT_MANAGER_INSTANCES_DIR: path.join(sb.A, 'instances'), AGENT_MANAGER_DISPATCH_TASK_ID: 'missing' },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout + r.stderr, /dispatch queue: missing is not claimable in .* this tick -- claiming nothing/);
  assert.ok(fs.existsSync(path.join(sb.B, 'queue', 'pending', 'aaa-other.json')));
});

function adhocTask(dir, id, extra = {}) {
  fs.writeFileSync(path.join(dir, 'queue', 'adhoc', `${id}.json`), JSON.stringify({ id, domain: 'adhoc', source: 'manual', title: id, promptContext: { rawText: id }, ...extra }));
}

test('a ready task still in adhoc/ of ANOTHER project is moved to pending/ by the offer and claimed in the same tick', async () => {
  const sb = sandbox();
  adhocTask(sb.B, 'ready-adhoc');
  task(sb.A, 'home-task');
  fs.writeFileSync(sb.queueFile, JSON.stringify([entry('ready-adhoc', sb.repoB)]));
  const lane = startLane(sb);
  try {
    assert.ok(await waitFor(() => /claiming ready-adhoc\.json/.test(lane.log()) && /claiming home-task\.json/.test(lane.log())), `log:\n${lane.log()}`);
    assert.match(lane.log(), /ready-adhoc was ready in adhoc\/ of .*\/B -- moved to pending\//);
    const first = lane.log().indexOf('claiming ready-adhoc.json');
    assert.ok(first < lane.log().indexOf('claiming home-task.json'), 'claimed by the tick the offer arrived in');
    assert.doesNotMatch(lane.log(), /ready-adhoc is not claimable/);
    assert.ok(!fs.existsSync(path.join(sb.B, 'queue', 'adhoc', 'ready-adhoc.json')));
  } finally { stop(lane.child); }
});

test('an adhoc task with an unmet dependency stays in adhoc/: its entry is released and the next entry is worked', async () => {
  const sb = sandbox();
  adhocTask(sb.B, 'waiting-adhoc', { dependsOn: ['not-finished'] });
  task(sb.B, 'second-task');
  fs.writeFileSync(sb.queueFile, JSON.stringify([entry('waiting-adhoc', sb.repoB), entry('second-task', sb.repoB)]));
  const lane = startLane(sb);
  try {
    assert.ok(await waitFor(() => /waiting-adhoc is not claimable by this lane in .* \(queue\/adhoc\) -- released/.test(lane.log()) && /claiming second-task\.json/.test(lane.log())), `log:\n${lane.log()}`);
    assert.doesNotMatch(lane.log(), /waiting-adhoc was ready|working waiting-adhoc/);
    assert.ok(fs.existsSync(path.join(sb.B, 'queue', 'adhoc', 'waiting-adhoc.json')));
    assert.ok(!fs.existsSync(path.join(sb.B, 'queue', 'pending', 'waiting-adhoc.json')));
  } finally { stop(lane.child); }
});

test('no dispatch queue file: today\'s behaviour, the lane claims its home work', async () => {
  const sb = sandbox();
  task(sb.A, 'home-task');
  task(sb.B, 'far-task');
  const lane = startLane(sb, NO_IDLE_WAIT);
  try {
    assert.ok(await waitFor(() => /claiming home-task\.json/.test(lane.log())), lane.log());
    assert.doesNotMatch(lane.log(), /dispatch queue: working/);
    assert.ok(fs.existsSync(path.join(sb.B, 'queue', 'pending', 'far-task.json')));
    // FF-13: a missing queue file counts as stale, said once (not once per tick).
    assert.ok(await waitFor(() => (lane.log().match(/tick at/g) || []).length >= 3, 30000), lane.log());
    assert.equal((lane.log().match(/dispatch queue stale: missing, using home order/g) || []).length, 1, lane.log());
  } finally { stop(lane.child); }
});

// FF-13: if the overseer stops refreshing the dispatch queue, lanes fall back to today's claim order and say so once.
function ageFile(file, ageMs) { const t = (Date.now() - ageMs) / 1000; fs.utimesSync(file, t, t); }

test('FF-13: a queue older than DISPATCH_QUEUE_STALE_MS is skipped: home order, one stale line, the entry is not taken', async () => {
  const sb = sandbox();
  task(sb.A, 'home-task');
  task(sb.B, 'far-task');
  fs.writeFileSync(sb.queueFile, JSON.stringify([entry('far-task', sb.repoB)]));
  ageFile(sb.queueFile, 20 * 60 * 1000);
  const lane = startLane(sb, NO_IDLE_WAIT);
  try {
    assert.ok(await waitFor(() => /claiming home-task\.json/.test(lane.log())), lane.log());
    assert.ok(await waitFor(() => (lane.log().match(/tick at/g) || []).length >= 3, 30000), lane.log());
    assert.equal((lane.log().match(/dispatch queue stale: 20m old, using home order/g) || []).length, 1, lane.log());
    assert.doesNotMatch(lane.log(), /dispatch queue: working/);
    assert.equal(JSON.parse(fs.readFileSync(sb.queueFile, 'utf8'))[0].claimedBy, undefined, 'a stale queue is not claimed from');
    assert.ok(fs.existsSync(path.join(sb.B, 'queue', 'pending', 'far-task.json')));
  } finally { stop(lane.child); }
});

test('FF-13: the overseer stamp decides over a fresh file time, and DISPATCH_QUEUE_STALE_MS sets the limit', async () => {
  const sb = sandbox();
  task(sb.A, 'home-task');
  task(sb.B, 'far-task');
  fs.writeFileSync(sb.queueFile, JSON.stringify([entry('far-task', sb.repoB)]));
  fs.writeFileSync(path.join(path.dirname(sb.queueFile), 'dispatch-queue.stamp.json'), JSON.stringify({ writtenAt: new Date(Date.now() - 3 * 60 * 1000).toISOString() }));
  const lane = startLane(sb, { ...NO_IDLE_WAIT, DISPATCH_QUEUE_STALE_MS: String(60 * 1000) });
  try {
    assert.ok(await waitFor(() => /claiming home-task\.json/.test(lane.log())), lane.log());
    assert.match(lane.log(), /dispatch queue stale: 3m old, using home order/);
    assert.doesNotMatch(lane.log(), /dispatch queue: working/);
  } finally { stop(lane.child); }
});

test('FF-13: when the queue is fresh again the lane says so once and works the queue again', async () => {
  const sb = sandbox();
  task(sb.B, 'far-task');
  fs.writeFileSync(sb.queueFile, JSON.stringify([entry('far-task', sb.repoB)]));
  ageFile(sb.queueFile, 20 * 60 * 1000);
  const lane = startLane(sb, NO_IDLE_WAIT);
  try {
    assert.ok(await waitFor(() => /dispatch queue stale: 20m old/.test(lane.log())), lane.log());
    assert.ok(await waitFor(() => (lane.log().match(/tick at/g) || []).length >= 2, 90000), lane.log()); // an idle lane sleeps its tick interval
    assert.doesNotMatch(lane.log(), /dispatch queue: working/);
    fs.writeFileSync(sb.queueFile, JSON.stringify([entry('far-task', sb.repoB)])); // the overseer writes again: fresh
    assert.ok(await waitFor(() => /claiming far-task\.json/.test(lane.log()), 90000), lane.log());
    // the fresh line ends the episode: later fresh ticks say nothing more
    const ticksAtClaim = (lane.log().match(/tick at/g) || []).length;
    assert.ok(await waitFor(() => (lane.log().match(/tick at/g) || []).length >= ticksAtClaim + 2, 90000), lane.log());
    assert.equal((lane.log().match(/dispatch queue fresh again \(0m old\), using the queue/g) || []).length, 1, lane.log());
    assert.equal((lane.log().match(/dispatch queue stale:/g) || []).length, 1, 'one line per stale episode');
  } finally { stop(lane.child); }
});

test('a script lane never takes a dispatch entry and never runs a dispatched tick', async () => {
  const sb = sandbox({ lane: { gpu: 'x', ollamaUrl: 'http://127.0.0.1:9', model: 'x', provider: 'script', taskClasses: ['tuning_experiment'] } });
  task(sb.B, 'far-task');
  fs.writeFileSync(sb.queueFile, JSON.stringify([entry('far-task', sb.repoB)]));
  const lane = startLane(sb);
  try {
    await waitFor(() => (lane.log().match(/tick at/g) || []).length >= 2, 30000);
    assert.doesNotMatch(lane.log(), /dispatch queue: working/);
    const q = JSON.parse(fs.readFileSync(sb.queueFile, 'utf8'));
    assert.equal(q[0].claimedBy, undefined);
    assert.ok(fs.existsSync(path.join(sb.B, 'queue', 'pending', 'far-task.json')));
  } finally { stop(lane.child); }
});

test('AGENT_MANAGER_DISPATCH_CLAIM=off: the lane never consults the dispatch queue', async () => {
  const sb = sandbox();
  task(sb.A, 'home-task');
  task(sb.B, 'far-task');
  fs.writeFileSync(sb.queueFile, JSON.stringify([entry('far-task', sb.repoB)]));
  const lane = startLane(sb, { AGENT_MANAGER_DISPATCH_CLAIM: 'off' });
  try {
    assert.ok(await waitFor(() => /claiming home-task\.json/.test(lane.log())), lane.log());
    assert.doesNotMatch(lane.log(), /dispatch queue: working/);
    assert.equal(JSON.parse(fs.readFileSync(sb.queueFile, 'utf8'))[0].claimedBy, undefined);
  } finally { stop(lane.child); }
});

test('a lane with an active pin never consults the dispatch queue (the pin wins)', async () => {
  const sb = sandbox();
  task(sb.B, 'far-task');
  const pins = path.join(sb.root, 'pins');
  fs.mkdirSync(pins);
  fs.writeFileSync(path.join(pins, 'worker-x.json'), JSON.stringify({ taskId: 'some-pinned-task' }));
  fs.writeFileSync(sb.queueFile, JSON.stringify([entry('far-task', sb.repoB)]));
  const lane = startLane(sb, { AGENT_MANAGER_PINNED_LANES_DIR: pins });
  try {
    await waitFor(() => (lane.log().match(/tick at/g) || []).length >= 2, 30000);
    assert.doesNotMatch(lane.log(), /dispatch queue: working/);
    assert.equal(JSON.parse(fs.readFileSync(sb.queueFile, 'utf8'))[0].claimedBy, undefined);
    assert.ok(fs.existsSync(path.join(sb.B, 'queue', 'pending', 'far-task.json')));
  } finally { stop(lane.child); }
});

test('a task that was claimable but not claimed by the dispatched tick (the tick resumed a leftover instead) is released afterwards', async () => {
  const sb = sandbox();
  fs.mkdirSync(path.join(sb.B, 'queue', 'drafting', 'worker-x'), { recursive: true });
  fs.writeFileSync(path.join(sb.B, 'queue', 'drafting', 'worker-x', 'leftover.json'), JSON.stringify({ id: 'leftover', domain: 'default', source: 'trouble_log', title: 't', promptContext: {} }));
  task(sb.B, 'far-task');
  fs.writeFileSync(sb.queueFile, JSON.stringify([entry('far-task', sb.repoB)]));
  const lane = startLane(sb);
  try {
    const ok = await waitFor(() => /far-task still waits in .*\/queue\/pending -- not claimed this tick -- released/.test(lane.log()));
    assert.ok(ok, lane.log());
    assert.match(lane.log(), /resuming leftover drafting item: leftover\.json/);
  } finally { stop(lane.child); }
});

test('an assigned task (live pin record for this lane) is claimed before an older premium dispatch entry', async () => {
  const sb = sandbox();
  task(sb.A, 'assigned-task');
  fs.writeFileSync(path.join(sb.A, 'queue', 'pending', 'older-premium.json'), JSON.stringify({ id: 'older-premium', domain: 'default', source: 'trouble_log', title: 'older-premium', premiumPriority: true, promptContext: {} }));
  const pins = path.join(sb.root, 'pins');
  fs.mkdirSync(pins);
  fs.writeFileSync(path.join(pins, 'worker-x.json'), JSON.stringify({ taskId: 'assigned-task', project: sb.repoA, stampedAt: '2026-12-22T01:44:00Z', wasOnBeforePin: true, gatewayStartedByPin: false }));
  fs.writeFileSync(sb.queueFile, JSON.stringify([entry('older-premium', sb.repoA)]));
  const lane = startLane(sb, { AGENT_MANAGER_PINNED_LANES_DIR: pins });
  try {
    assert.ok(await waitFor(() => /claiming assigned-task\.json/.test(lane.log())), `the assigned task was claimed; log:\n${lane.log()}`);
    const assigned = lane.log().indexOf('claiming assigned-task.json');
    const premium = lane.log().indexOf('claiming older-premium.json');
    assert.ok(premium === -1 || premium > assigned, 'the assigned task went before the premium entry');
    assert.doesNotMatch(lane.log(), /dispatch queue: working older-premium/);
  } finally { stop(lane.child); }
});

// Dispatched ticks do only their dispatched task: no critical borrow, no review first (scripts/local-worker.sh).
function setCritical(sb, id, project) {
  const dir = path.join(sb.root, 'state');
  fs.mkdirSync(dir, { recursive: true });
  const item = { type: 'task', id, project, setAt: new Date().toISOString(), setBy: 'test' };
  fs.writeFileSync(path.join(dir, 'critical-state.json'), JSON.stringify({ ...item, items: [item] }));
}

function onceIn(sb, pipeline, repo, extra = {}) {
  return spawnSync('bash', [SCRIPT, 'worker-x', '--once'], {
    encoding: 'utf8', timeout: 120000,
    env: { ...sb.env, AGENT_MANAGER_REPO_ROOT: repo, AGENT_MANAGER_PIPELINE_DIR: pipeline, AGENT_MANAGER_DOMAINS_PATH: path.join(pipeline, 'task-domains.json'), AGENT_MANAGER_INSTANCES_DIR: path.join(sb.A, 'instances'), AGENT_MANAGER_CRITICAL_STATE_DIR: path.join(sb.root, 'state'), ...extra },
  });
}

test('a dispatched task in project B is claimed in B while the critical list names a task of project A', () => {
  const sb = sandbox();
  task(sb.B, 'zzz-wanted');
  task(sb.A, 'crit-a');
  setCritical(sb, 'crit-a', sb.repoA);
  const r = onceIn(sb, sb.B, sb.repoB, { AGENT_MANAGER_DISPATCH_TASK_ID: 'zzz-wanted' });
  const out = r.stdout + r.stderr;
  assert.match(out, /claiming zzz-wanted\.json/, out);
  assert.doesNotMatch(out, /borrowing a tick from/, out);
});

test('a dispatched task is claimed although the review queue of its project holds an unclaimed item', () => {
  const sb = sandbox();
  task(sb.B, 'zzz-wanted');
  fs.writeFileSync(path.join(sb.B, 'queue', 'review', 'rev-item.json'), JSON.stringify({ id: 'rev-item', domain: 'default', source: 'trouble_log', title: 'r', promptContext: {} }));
  const runner = path.join(sb.root, 'fake-review.sh');
  fs.writeFileSync(runner, '#!/bin/bash\nexit 10\n', { mode: 0o755 });   // a review that took one item: exit 10, as review-runner.sh does
  const r = onceIn(sb, sb.B, sb.repoB, { AGENT_MANAGER_DISPATCH_TASK_ID: 'zzz-wanted', AGENT_MANAGER_LANE_DOES_REVIEW: 'true', AGENT_MANAGER_LANE_REVIEW_RUNNER: runner });
  const out = r.stdout + r.stderr;
  assert.match(out, /claiming zzz-wanted\.json/, out);
});

test('an ordinary tick (no dispatch id) still borrows a critical task of another project', () => {
  const sb = sandbox();
  task(sb.B, 'home-b');
  task(sb.A, 'crit-a');
  setCritical(sb, 'crit-a', sb.repoA);
  const r = onceIn(sb, sb.B, sb.repoB);
  assert.match(r.stdout + r.stderr, /borrowing a tick from/, r.stdout + r.stderr);
});

test('a dispatched tick that ends without claiming its task ends the lane tick: the NEXT dispatch entry comes before home, borrowed or premium work', async () => {
  const sb = sandbox();
  task(sb.A, 'home-task');
  task(sb.B, 'first-task');
  task(sb.B, 'second-task');
  fs.writeFileSync(sb.queueFile, JSON.stringify([entry('first-task', sb.repoB), entry('second-task', sb.repoB)]));
  // A bash in front of the real one: the one-off run for first-task ends at once with 0 and leaves the task waiting; everything else is the real script.
  const bin = path.join(sb.root, 'bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'bash'), '#!/bin/sh\nif [ "$AGENT_MANAGER_DISPATCH_TASK_ID" = first-task ]; then exit 0; fi\nexec /bin/bash "$@"\n', { mode: 0o755 });
  const lane = startLane(sb, { ...NO_IDLE_WAIT, PATH: `${bin}:${process.env.PATH}` });
  try {
    const ok = await waitFor(() => /claiming second-task\.json/.test(lane.log()) || /claiming home-task\.json/.test(lane.log()));
    assert.ok(ok, lane.log());
    assert.match(lane.log(), /first-task still waits in .* -- not claimed this tick -- released/);
    assert.match(lane.log(), /claiming second-task\.json/);
    assert.doesNotMatch(lane.log(), /claiming home-task\.json/, `home work was taken before the next entry; log:\n${lane.log()}`);
    assert.equal((lane.log().match(/working first-task/g) || []).length, 1, 'the passed-over entry is not tried again inside the skip window');
  } finally { stop(lane.child); }
});

test('a dispatched tick that stops for host RAM pressure keeps its entry first: it is claimed when the host is calm, before the next entry and before home work', async () => {
  const sb = sandbox();
  task(sb.A, 'home-task');
  task(sb.B, 'first-task');
  task(sb.B, 'second-task');
  fs.writeFileSync(sb.queueFile, JSON.stringify([entry('first-task', sb.repoB), entry('second-task', sb.repoB)]));
  // The first one-off run sees a tight host (its own marker); every other run, and the lane itself, sees the calm one.
  const tight = path.join(sb.root, 'state', 'tight.json'); const once = path.join(sb.root, 'state', 'seen-tight');
  fs.writeFileSync(tight, JSON.stringify({ state: 'critical', reason: 'test' }));
  const bin = path.join(sb.root, 'bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'bash'), `#!/bin/sh\nif [ -n "$AGENT_MANAGER_DISPATCH_TASK_ID" ] && [ ! -e "${once}" ]; then : > "${once}"; AGENT_MANAGER_MEM_PRESSURE_MARKER="${tight}"; export AGENT_MANAGER_MEM_PRESSURE_MARKER; fi\nexec /bin/bash "$@"\n`, { mode: 0o755 });
  const lane = startLane(sb, { ...NO_IDLE_WAIT, PATH: `${bin}:${process.env.PATH}` });
  try {
    const ok = await waitFor(() => /claiming (first|second|home)-task\.json/.test(lane.log()));
    assert.ok(ok, lane.log());
    assert.match(lane.log(), /first-task was not started \(host RAM pressure\) -- released, it keeps its place/);
    assert.equal(lane.log().match(/claiming (first|second|home)-task\.json/)[1], 'first', lane.log());
  } finally { stop(lane.child); }
});

// A pinned or critical task goes before an ordinary review (urgent_before_review_tick). The fake reviewer always finds one more review, as on a full review queue.
function reviewingLane(sb, reason) {
  const ran = path.join(sb.root, 'reviews-ran');
  const runner = path.join(sb.root, 'fake-review.sh');
  fs.writeFileSync(runner, `#!/bin/bash\necho ran >> '${ran}'\nexit 10\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(sb.A, 'queue', 'review', 'rev-item.json'), JSON.stringify({ id: 'rev-item', domain: 'default', source: 'trouble_log', title: 'r', promptContext: {} }));
  task(sb.B, 'far-task');
  fs.writeFileSync(sb.queueFile, JSON.stringify([{ ...entry('far-task', sb.repoB), reason }]));
  const reviews = () => { try { return fs.readFileSync(ran, 'utf8').trim().split('\n').length; } catch { return 0; } };
  const lane = startLane(sb, { ...NO_IDLE_WAIT, AGENT_MANAGER_LANE_DOES_REVIEW: 'true', AGENT_MANAGER_LANE_REVIEW_RUNNER: runner, AGENT_MANAGER_CRITICAL_STATE_DIR: path.join(sb.root, 'state') });
  return { lane, reviews };
}

test('a critical task is claimed before an ordinary review, and the review follows', async () => {
  const sb = sandbox();
  const { lane, reviews } = reviewingLane(sb, 'score 1; critical slot');
  try {
    assert.ok(await waitFor(() => /claiming far-task\.json/.test(lane.log()) || reviews() >= 3), lane.log());
    assert.match(lane.log(), /claiming far-task\.json/, 'claimed while reviews were waiting');
    assert.ok(await waitFor(() => reviews() > 0), 'the ordinary review is done in a later tick');
  } finally { stop(lane.child); }
});

test('an ordinary queue entry still waits behind reviews', async () => {
  const sb = sandbox();
  const { lane, reviews } = reviewingLane(sb, 'test');
  try {
    assert.ok(await waitFor(() => reviews() >= 2), lane.log());
    assert.doesNotMatch(lane.log(), /claiming far-task\.json/);
  } finally { stop(lane.child); }
});

test('a critical draft waiting for review goes before a critical task', async () => {
  const sb = sandbox();
  setCritical(sb, 'rev-item', sb.repoA);
  const { lane, reviews } = reviewingLane(sb, 'score 1; critical slot');
  try {
    assert.ok(await waitFor(() => reviews() >= 2), lane.log());
    assert.doesNotMatch(lane.log(), /claiming far-task\.json/);
  } finally { stop(lane.child); }
});
