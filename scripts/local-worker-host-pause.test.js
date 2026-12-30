'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
// rx580 FF-3: a lane whose model runs on another machine (lanes.json "node") yields to that machine's website.
//   - A draft stopped by src/ollama-http.js because the host paused ("lane host <node> is paused (site in use): model call stopped") goes straight back
//     to pending/ with a history line: no draftFailureCount, no infra round, no block, and the draft attempt the stopped pass recorded is taken off.
//   - While the host is paused the lane claims nothing: a task left in its drafting/ goes back to pending/ uncounted, and the heartbeat says
//     status disabled with pass "site-in-use".
//   - The model is unloaded from the host through the GPU arbiter (it logs one line; inside a test run the arbiter refuses the real call).
// The worker runs for real in a sandbox; only src/local-draft.js is replaced by a stub that prints STUB_DRAFT_RESULT (every other src entry is a symlink),
// as in scripts/local-worker-lane-off-release.test.js.
// Run: node --test scripts/local-worker-host-pause.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { hostPauseMessage } = require('../src/ollama-http.js');

const REAL = path.join(__dirname, '..');

function run({ reason = 'x', hostPaused = false, attempts } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-hostpause-'));
  const mk = (...p) => { const d = path.join(root, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
  const pkg = mk('pkg'); mk('pkg', 'scripts'); mk('pkg', 'src');
  for (const f of fs.readdirSync(path.join(REAL, 'scripts'))) fs.symlinkSync(path.join(REAL, 'scripts', f), path.join(pkg, 'scripts', f));
  for (const f of fs.readdirSync(path.join(REAL, 'src'))) if (f !== 'local-draft.js') fs.symlinkSync(path.join(REAL, 'src', f), path.join(pkg, 'src', f));
  fs.writeFileSync(path.join(pkg, 'src', 'local-draft.js'), "process.stdout.write(process.env.STUB_DRAFT_RESULT + '\\n');\n");
  fs.symlinkSync(path.join(REAL, 'node_modules'), path.join(pkg, 'node_modules'));
  const P = mk('P'); mk('repo'); mk('home');
  for (const d of ['pending', 'adhoc', 'drafting', 'review', 'blocked', 'done']) mk('P', 'queue', d);
  mk('P', 'queue', 'drafting', 'worker-rx580');
  fs.writeFileSync(path.join(P, 'task-domains.json'), '{}');
  const task = { id: 't-1', domain: 'default', source: 'trouble_log', title: 't', status: 'drafting', history: [] };
  if (attempts) task.draftAttempts = attempts;
  fs.writeFileSync(path.join(P, 'queue', 'drafting', 'worker-rx580', 't-1.json'), JSON.stringify(task));
  const marker = path.join(root, 'mem-marker.json');
  fs.writeFileSync(marker, JSON.stringify({ state: 'ok', seq: 1, at: new Date().toISOString() }));
  const projectsPath = path.join(root, 'projects.json');
  fs.writeFileSync(projectsPath, JSON.stringify([{ repoRoot: path.join(root, 'repo'), pipelineDir: P, domainsPath: path.join(P, 'task-domains.json'), label: 'P' }]));
  const lanesPath = path.join(root, 'lanes.json');
  fs.writeFileSync(lanesPath, JSON.stringify([{ gpu: 'rx580', ollamaUrl: 'http://127.0.0.1:9', model: 'x', node: 'grimm' }]));
  const nodesDir = mk('nodes');
  fs.writeFileSync(path.join(nodesDir, 'nodes.json'), JSON.stringify({ grimm: { id: 'grimm', paused: hostPaused, lastSeen: new Date().toISOString() } }));
  const r = spawnSync('bash', [path.join(pkg, 'scripts', 'local-worker.sh'), 'worker-rx580', '--once'], {
    encoding: 'utf8', timeout: 120000,
    env: { ...process.env, HOME: path.join(root, 'home'), OLLAMA_URL: 'http://127.0.0.1:9', MODEL_URL: 'http://127.0.0.1:9', LOCAL_MODEL: 'x', AGENT_MANAGER_TASK_SOURCES: 'none-such',
      AGENT_MANAGER_PROJECTS_PATH: projectsPath, AGENT_MANAGER_POOL_STATE_PATH: path.join(root, 'pool-state.json'), ORC_TICK_SECS: '2', AGENT_MANAGER_ENDPOINT_PROBE: 'off', AGENT_MANAGER_MEM_PRESSURE_MARKER: marker,
      AGENT_MANAGER_REPO_ROOT: path.join(root, 'repo'), AGENT_MANAGER_PIPELINE_DIR: P, AGENT_MANAGER_DOMAINS_PATH: path.join(P, 'task-domains.json'),
      AGENT_MANAGER_INSTANCES_DIR: path.join(P, 'instances'), AGENT_MANAGER_LANES_PATH: lanesPath, AGENT_MANAGER_NODES_DIR: nodesDir, AGENT_MANAGER_LANE_NODE: 'grimm',
      STUB_DRAFT_RESULT: JSON.stringify({ succeeded: false, reason }) },
  });
  const where = {};
  for (const d of ['pending', 'review', 'blocked', 'done']) where[d] = fs.readdirSync(path.join(P, 'queue', d)).filter((f) => f.endsWith('.json'));
  where.drafting = fs.readdirSync(path.join(P, 'queue', 'drafting', 'worker-rx580'));
  const at = (d, f) => JSON.parse(fs.readFileSync(path.join(P, 'queue', d, f), 'utf8'));
  const out = where.pending[0] ? at('pending', where.pending[0]) : where.blocked[0] ? at('blocked', where.blocked[0]) : where.drafting[0] ? at(path.join('drafting', 'worker-rx580'), where.drafting[0]) : null;
  let hb = null;
  try { hb = JSON.parse(fs.readFileSync(path.join(P, 'instances', 'worker-rx580.json'), 'utf8')); } catch (_) { /* none written */ }
  // The worker writes its own lines to its per-lane log file under the sandbox HOME, not to stderr: read both.
  const logs = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (/local-worker-worker-rx580\.log$/.test(e.name)) logs.push(fs.readFileSync(f, 'utf8')); } };
  try { walk(root); } catch (_) { /* no log */ }
  const log = `${r.stderr}\n${logs.join('\n')}`;
  return { r, where, task: out, hb, log };
}

test('a draft stopped because the model host paused goes back to pending/ uncounted, and the stopped attempt is taken off', () => {
  const msg = hostPauseMessage('grimm');
  const keep = { attemptNo: 1, outcome: 'blocked', blockedReason: 'an earlier, real failure' };
  const stopped = { attemptNo: 2, outcome: 'blocked', blockedReason: `local write-agentic draft failed: ${msg}` };
  const { r, where, task, log } = run({ reason: `local write-agentic draft failed: ${msg}`, attempts: [keep, stopped] });
  assert.deepEqual(where.pending, ['t-1.json'], r.stderr);
  assert.deepEqual(where.drafting, []);
  assert.deepEqual(where.blocked, []);
  assert.equal(task.draftFailureCount, undefined, 'not counted as a failure');
  assert.equal(task.infraRequeueCount, undefined, 'not counted as an infra round');
  assert.deepEqual(task.draftAttempts, [keep], 'only the stopped attempt is removed');
  const last = task.history[task.history.length - 1];
  assert.equal(last.stage, 'requeued');
  assert.equal(last.detail, `released: ${msg} -- no draft attempt recorded, not counted against this task`);
  // The worker's own lines from inside the draft step do not reach this sandbox's stderr or log (the same holds for the lane-off test on main), so the
  // unload is checked by the GPU arbiter's own line: it was asked for this lane, and refused the real call because this is a test run.
  assert.match(log, /\[gpu-arbiter\] unload worker-rx580: x at http:\/\/127\.0\.0\.1:9 -> failed: gpu-arbiter: real Ollama call refused inside a test run/);
});

test('a task whose only attempt was the stopped one keeps no draftAttempts at all', () => {
  const msg = hostPauseMessage('grimm');
  const { task } = run({ reason: msg, attempts: [{ attemptNo: 1, blockedReason: msg }] });
  assert.equal(task.draftAttempts, undefined);
});

test('every other failed draft is counted exactly as before', () => {
  for (const reason of ['local write-agentic draft failed: boom', 'lane host grimm is paused: something else', 'lane host GRIMM is paused (site in use): model call stopped']) {
    const { where, task } = run({ reason });
    // The harness runs --once: that lane has no next tick here, so the counted item is handed back to pending/ for another tick to pick up.
    assert.deepEqual(where.pending, ['t-1.json'], reason);
    assert.deepEqual(where.drafting, [], reason);
    assert.equal(task.draftFailureCount, 1, reason);
    assert.ok(!task.history.some((h) => h.stage === 'requeued' && /site in use/.test(String(h.detail))), reason);
  }
});

test('while the host is paused the lane claims nothing, releases its leftover uncounted, unloads once and heartbeats site-in-use', () => {
  const { r, where, task, hb, log } = run({ hostPaused: true, reason: 'must not be drafted' });
  assert.deepEqual(where.pending, ['t-1.json'], r.stderr);
  assert.deepEqual(where.drafting, []);
  assert.equal(task.draftFailureCount, undefined);
  assert.match(task.history[task.history.length - 1].detail, /^released: model host paused \(site in use\) with this item left in its drafting folder -- no draft attempt recorded, not counted as a failure$/);
  assert.match(log, /paused: model host site in use \{"node":"grimm"/);
  assert.equal((log.match(/\[gpu-arbiter\] unload worker-rx580/g) || []).length, 1, 'unloaded once');
  assert.equal(hb.status, 'disabled');
  assert.equal(hb.currentPass, 'site-in-use');
});
