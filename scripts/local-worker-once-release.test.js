'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
// A --once tick (borrowed, dispatch queue, pinned, critical, premium) is the only tick the lane runs in that project, so a draft that only failed or was paused
// must not wait in drafting/<lane>/ for a later tick: it goes back to pending/ as the tick ends (2026-12-14: HUB0001-06 sat 36 minutes until taken by hand).
// A daemon's own home tick still keeps it in drafting/. The worker runs for real in a sandbox; only src/local-draft.js is replaced by a stub that prints the
// JSON result in STUB_DRAFT_RESULT (every other src entry is a symlink), as in scripts/local-worker-lane-off-release.test.js.
// Run: node --test scripts/local-worker-once-release.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { FORGE_PAUSE_MESSAGE } = require('../src/gpu-guard.js');

const REAL = path.join(__dirname, '..');

function sandbox(reason, { from = 'drafting', failures, taken = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-oncerel-'));
  const mk = (...p) => { const d = path.join(root, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
  const pkg = mk('pkg'); mk('pkg', 'scripts'); mk('pkg', 'src');
  for (const f of fs.readdirSync(path.join(REAL, 'scripts'))) fs.symlinkSync(path.join(REAL, 'scripts', f), path.join(pkg, 'scripts', f));
  for (const f of fs.readdirSync(path.join(REAL, 'src'))) if (f !== 'local-draft.js') fs.symlinkSync(path.join(REAL, 'src', f), path.join(pkg, 'src', f));
  fs.writeFileSync(path.join(pkg, 'src', 'local-draft.js'), "process.stdout.write(process.env.STUB_DRAFT_RESULT + '\\n');\n");
  fs.symlinkSync(path.join(REAL, 'node_modules'), path.join(pkg, 'node_modules'));
  const P = mk('P'); mk('repo'); mk('home');
  for (const d of ['pending', 'adhoc', 'drafting', 'review', 'blocked', 'done']) mk('P', 'queue', d);
  mk('P', 'queue', 'drafting', 'worker-x');
  fs.writeFileSync(path.join(P, 'task-domains.json'), '{}');
  const record = { id: 't-1', domain: 'default', source: 'trouble_log', title: 't', history: [], promptContext: {} };
  if (failures) record.draftFailureCount = failures;
  const at = from === 'drafting' ? path.join(P, 'queue', 'drafting', 'worker-x') : path.join(P, 'queue', 'pending');
  fs.writeFileSync(path.join(at, 't-1.json'), JSON.stringify(record));
  if (taken) fs.writeFileSync(path.join(P, 'queue', 'pending', 't-1.json'), JSON.stringify({ id: 't-1', marker: 'the other copy' }));
  const marker = path.join(root, 'mem-marker.json');
  fs.writeFileSync(marker, JSON.stringify({ state: 'ok', seq: 1, at: new Date().toISOString() }));
  const projectsPath = path.join(root, 'projects.json');
  fs.writeFileSync(projectsPath, JSON.stringify([{ repoRoot: path.join(root, 'repo'), pipelineDir: P, domainsPath: path.join(P, 'task-domains.json'), label: 'P' }]));
  const env = { ...process.env, HOME: path.join(root, 'home'), OLLAMA_URL: 'http://127.0.0.1:9', MODEL_URL: 'http://127.0.0.1:9', LOCAL_MODEL: 'x', AGENT_MANAGER_TASK_SOURCES: 'none-such',
    AGENT_MANAGER_PROJECTS_PATH: projectsPath, AGENT_MANAGER_POOL_STATE_PATH: path.join(root, 'pool-state.json'), ORC_TICK_SECS: '1', AGENT_MANAGER_ENDPOINT_PROBE: 'off', AGENT_MANAGER_MEM_PRESSURE_MARKER: marker,
    AGENT_MANAGER_REPO_ROOT: path.join(root, 'repo'), AGENT_MANAGER_PIPELINE_DIR: P, AGENT_MANAGER_DOMAINS_PATH: path.join(P, 'task-domains.json'),
    AGENT_MANAGER_INSTANCES_DIR: path.join(P, 'instances'), STUB_DRAFT_RESULT: JSON.stringify({ succeeded: false, reason }) };
  const list = (...d) => fs.readdirSync(path.join(P, 'queue', ...d)).filter((f) => f.endsWith('.json'));
  const read = (...d) => JSON.parse(fs.readFileSync(path.join(P, 'queue', ...d, 't-1.json'), 'utf8'));
  return { P, env, script: path.join(pkg, 'scripts', 'local-worker.sh'), list, read };
}

function once(reason, opts) {
  const sb = sandbox(reason, opts);
  const r = spawnSync('bash', [sb.script, 'worker-x', '--once'], { encoding: 'utf8', timeout: 120000, env: sb.env });
  return { ...sb, r };
}

const released = (task) => task.history.filter((h) => h.stage === 'released');

for (const from of ['drafting', 'pending']) {
  test(`--once: a failed draft (${from === 'drafting' ? 'resumed' : 'just claimed'}) goes back to pending/ with the failure counted and a history line`, () => {
    for (const reason of ['local write-agentic draft failed: boom', 'local write-agentic draft failed: Ollama HTTP 502: claude did not answer within 100000 ms']) {
      const sb = once(reason, { from });
      assert.deepEqual(sb.list('pending'), ['t-1.json'], sb.r.stderr);
      assert.deepEqual(sb.list('drafting', 'worker-x'), []);
      const task = sb.read('pending');
      assert.equal(task.draftFailureCount, 1);
      assert.equal(released(task).length, 1);
      assert.match(released(task)[0].detail, /^released: the one-off tick of worker-x ended with the draft not finished/);
      assert.ok(released(task)[0].detail.includes(reason), 'the failure text is kept: a --once tick drops stderr');
    }
  });
}

test('--once: a Forge GPU pause releases the item too, without counting a failure', () => {
  const sb = once(`local write-agentic draft failed: ${FORGE_PAUSE_MESSAGE}`);
  assert.deepEqual(sb.list('pending'), ['t-1.json'], sb.r.stderr);
  const task = sb.read('pending');
  assert.equal(task.draftFailureCount, undefined);
  assert.equal(released(task).length, 1);
});

test('--once: a rate-limit deferral stays in drafting/ and waits for its reset', () => {
  const sb = once('local write-agentic draft failed: HTTP 429: hourly token budget reached');
  assert.deepEqual(sb.list('drafting', 'worker-x'), ['t-1.json'], sb.r.stderr);
  assert.deepEqual(sb.list('pending'), []);
  const task = sb.read('drafting', 'worker-x');
  assert.ok(task.deferUntil);
  assert.equal(released(task).length, 0);
});

function pin(sb, taskId) {
  const dir = path.join(sb.P, 'pins');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'worker-x.json'), JSON.stringify({ laneId: 'worker-x', taskId }, null, 2));
  return dir;
}

test('--once: the lane\'s pinned task stays in drafting/ for the next pinned tick; a pin on another task changes nothing', () => {
  for (const [pinned, stays] of [['t-1', true], ['t-other', false]]) {
    const sb = sandbox('local write-agentic draft failed: boom');   // a leftover in drafting/: the shape the next pinned tick finds
    sb.env.AGENT_MANAGER_PINNED_LANES_DIR = pin(sb, pinned);
    const r = spawnSync('bash', [sb.script, 'worker-x', '--once'], { encoding: 'utf8', timeout: 120000, env: sb.env });
    assert.ok([0, 10, 11].includes(r.status), r.stderr);
    assert.deepEqual(sb.list('drafting', 'worker-x'), stays ? ['t-1.json'] : [], pinned);
    assert.deepEqual(sb.list('pending'), stays ? [] : ['t-1.json'], pinned);
    const task = stays ? sb.read('drafting', 'worker-x') : sb.read('pending');
    assert.equal(task.draftFailureCount, 1);
    assert.equal(released(task).length, stays ? 0 : 1);
  }
});

test('--once: the retry limit still gives up (blocked/, not released)', () => {
  const sb = once('local write-agentic draft failed: boom', { failures: 4 });
  assert.deepEqual(sb.list('blocked'), ['t-1.json'], sb.r.stderr);
  assert.deepEqual(sb.list('pending'), []);
  assert.equal(released(sb.read('blocked')).length, 0);
});

test('--once: a record already in pending/ is never overwritten and the drafting copy is left alone', () => {
  const sb = once('local write-agentic draft failed: boom', { taken: true });
  assert.equal(sb.read('pending').marker, 'the other copy', sb.r.stderr);
  assert.deepEqual(sb.list('drafting', 'worker-x'), ['t-1.json']);
  assert.equal(released(sb.read('drafting', 'worker-x')).length, 0);
});

test('a daemon\'s own home tick still keeps a failed draft in drafting/ and resumes it itself', async () => {
  const sb = sandbox('local write-agentic draft failed: boom', { from: 'pending' });
  const child = spawn('bash', [sb.script, 'worker-x'], { detached: true, stdio: 'ignore', env: sb.env });
  try {
    let task = null;
    const end = Date.now() + 90000;
    while (Date.now() < end) {
      try { const t = sb.read('drafting', 'worker-x'); if (t.draftFailureCount >= 2) { task = t; break; } } catch { /* not there yet */ }
      try { if (released(sb.read('pending')).length) break; } catch { /* not there */ }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(task, 'the daemon resumed its own drafting item a second time');
    assert.equal(released(task).length, 0);
  } finally {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
  }
});
