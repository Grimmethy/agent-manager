'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
// local-worker.sh files a draft result by its flags: recorded -> done/, blocked -> blocked/ (wins), plain success -> review/. The worker runs for real in a
// sandbox; only src/local-draft.js is replaced by a stub that prints the JSON result in STUB_DRAFT_RESULT (every other src entry is a symlink).
// Run: node --test scripts/local-worker-recorded.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REAL = path.join(__dirname, '..');

function run(draftResult) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-recorded-'));
  const mk = (...p) => { const d = path.join(root, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
  const pkg = mk('pkg');
  fs.symlinkSync(path.join(REAL, 'scripts'), path.join(pkg, 'scripts'));
  // scripts must resolve ../src to the STUBBED src, so scripts is a real dir of symlinks instead.
  fs.rmSync(path.join(pkg, 'scripts'));
  mk('pkg', 'scripts'); mk('pkg', 'src');
  for (const f of fs.readdirSync(path.join(REAL, 'scripts'))) fs.symlinkSync(path.join(REAL, 'scripts', f), path.join(pkg, 'scripts', f));
  for (const f of fs.readdirSync(path.join(REAL, 'src'))) if (f !== 'local-draft.js') fs.symlinkSync(path.join(REAL, 'src', f), path.join(pkg, 'src', f));
  fs.writeFileSync(path.join(pkg, 'src', 'local-draft.js'), "process.stdout.write(process.env.STUB_DRAFT_RESULT + '\\n');\n");
  fs.symlinkSync(path.join(REAL, 'node_modules'), path.join(pkg, 'node_modules'));
  const P = mk('P'); mk('repo'); mk('home');
  for (const d of ['pending', 'adhoc', 'drafting', 'review', 'blocked', 'done']) mk('P', 'queue', d);
  mk('P', 'queue', 'drafting', 'worker-x');
  fs.writeFileSync(path.join(P, 'task-domains.json'), '{}');
  fs.writeFileSync(path.join(P, 'queue', 'drafting', 'worker-x', 't-1.json'), JSON.stringify({ id: 't-1', domain: 'default', source: 'trouble_log', title: 't', status: 'drafting', history: [] }));
  // The worker yields while the host's memory marker says critical; a fresh 'ok' marker of this sandbox's own keeps the test independent of host load.
  const marker = path.join(root, 'mem-marker.json');
  fs.writeFileSync(marker, JSON.stringify({ state: 'ok', seq: 1, at: new Date().toISOString() }));
  const projectsPath = path.join(root, 'projects.json');
  fs.writeFileSync(projectsPath, JSON.stringify([{ repoRoot: path.join(root, 'repo'), pipelineDir: P, domainsPath: path.join(P, 'task-domains.json'), label: 'P' }]));
  const r = spawnSync('bash', [path.join(pkg, 'scripts', 'local-worker.sh'), 'worker-x', '--once'], {
    encoding: 'utf8', timeout: 120000,
    env: { ...process.env, HOME: path.join(root, 'home'), OLLAMA_URL: 'http://127.0.0.1:9', MODEL_URL: 'http://127.0.0.1:9', LOCAL_MODEL: 'x', AGENT_MANAGER_TASK_SOURCES: 'none-such',
      AGENT_MANAGER_PROJECTS_PATH: projectsPath, AGENT_MANAGER_POOL_STATE_PATH: path.join(root, 'pool-state.json'), ORC_TICK_SECS: '2', AGENT_MANAGER_ENDPOINT_PROBE: 'off', AGENT_MANAGER_MEM_PRESSURE_MARKER: marker,
      AGENT_MANAGER_REPO_ROOT: path.join(root, 'repo'), AGENT_MANAGER_PIPELINE_DIR: P, AGENT_MANAGER_DOMAINS_PATH: path.join(P, 'task-domains.json'),
      AGENT_MANAGER_INSTANCES_DIR: path.join(P, 'instances'), STUB_DRAFT_RESULT: JSON.stringify(draftResult) },
  });
  const where = {};
  for (const d of ['review', 'blocked', 'done']) where[d] = fs.readdirSync(path.join(P, 'queue', d)).filter((f) => f.endsWith('.json'));
  where.drafting = fs.readdirSync(path.join(P, 'queue', 'drafting', 'worker-x'));
  return { r, where };
}

test('a recorded draft result moves the task to done/ with no review', () => {
  const { r, where } = run({ succeeded: true, recorded: true });
  assert.deepEqual(where.done, ['t-1.json'], r.stderr);
  assert.deepEqual(where.review, []);
  assert.deepEqual(where.blocked, []);
  assert.match(r.stderr, /recorded t-1 -- script handler finished, no review needed/);
});

test('blocked keeps priority over recorded', () => {
  const { where } = run({ succeeded: true, recorded: true, blocked: true });
  assert.deepEqual(where.blocked, ['t-1.json']);
  assert.deepEqual(where.done, []);
});

test('a plain successful draft still goes to review/', () => {
  const { where } = run({ succeeded: true });
  assert.deepEqual(where.review, ['t-1.json']);
  assert.deepEqual(where.done, []);
});

test('recorded without succeeded does not reach done/', () => {
  const { where } = run({ succeeded: false, recorded: true });
  assert.deepEqual(where.done, []);
});

// Recorded results with a node id: a node files them in node-outbox/ (so they ship to wok); wok and concern-/question- names keep done/.
function runRecorded(nodeId, fileName) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-recorded-node-'));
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
  const id = fileName.replace(/\.json$/, '');
  fs.writeFileSync(path.join(P, 'queue', 'drafting', 'worker-x', fileName), JSON.stringify({ id, domain: 'default', source: 'trouble_log', title: 't', status: 'drafting', history: [] }));
  const marker = path.join(root, 'mem-marker.json');
  fs.writeFileSync(marker, JSON.stringify({ state: 'ok', seq: 1, at: new Date().toISOString() }));
  const projectsPath = path.join(root, 'projects.json');
  fs.writeFileSync(projectsPath, JSON.stringify([{ repoRoot: path.join(root, 'repo'), pipelineDir: P, domainsPath: path.join(P, 'task-domains.json'), label: 'P' }]));
  const env = { ...process.env, HOME: path.join(root, 'home'), OLLAMA_URL: 'http://127.0.0.1:9', MODEL_URL: 'http://127.0.0.1:9', LOCAL_MODEL: 'x', AGENT_MANAGER_TASK_SOURCES: 'none-such',
    AGENT_MANAGER_PROJECTS_PATH: projectsPath, AGENT_MANAGER_POOL_STATE_PATH: path.join(root, 'pool-state.json'), ORC_TICK_SECS: '2', AGENT_MANAGER_ENDPOINT_PROBE: 'off', AGENT_MANAGER_MEM_PRESSURE_MARKER: marker,
    AGENT_MANAGER_REPO_ROOT: path.join(root, 'repo'), AGENT_MANAGER_PIPELINE_DIR: P, AGENT_MANAGER_DOMAINS_PATH: path.join(P, 'task-domains.json'),
    AGENT_MANAGER_INSTANCES_DIR: path.join(P, 'instances'), STUB_DRAFT_RESULT: JSON.stringify({ succeeded: true, recorded: true }) };
  delete env.AGENT_MANAGER_NODE_ID;
  if (nodeId !== undefined) env.AGENT_MANAGER_NODE_ID = nodeId;
  const r = spawnSync('bash', [path.join(pkg, 'scripts', 'local-worker.sh'), 'worker-x', '--once'], { encoding: 'utf8', timeout: 120000, env });
  const list = (d) => { const dir = path.join(P, 'queue', d); return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')) : []; };
  const where = {};
  for (const d of ['review', 'blocked', 'done', 'node-outbox']) where[d] = list(d);
  return { r, where };
}

test('recorded on a node ends in node-outbox/, not done/', () => {
  const { r, where } = runRecorded('grimm', 't-1.json');
  assert.deepEqual(where['node-outbox'], ['t-1.json'], r.stderr);
  assert.deepEqual(where.done, []);
  assert.deepEqual(where.review, []);
  assert.match(r.stderr, /recorded t-1 -- script handler finished, no review needed: moved to node-outbox\//);
});

test('recorded with no node id still ends in done/', () => {
  const { r, where } = runRecorded(undefined, 't-1.json');
  assert.deepEqual(where.done, ['t-1.json'], r.stderr);
  assert.deepEqual(where['node-outbox'], []);
  assert.match(r.stderr, /moved to done\//);
});

test('recorded concern- on a node keeps today\'s done/ path', () => {
  const { r, where } = runRecorded('grimm', 'concern-t-1.json');
  assert.deepEqual(where['node-outbox'], [], r.stderr);
  assert.match(r.stderr, /moved to done\//);
});

test('recorded question- on a node keeps today\'s done/ path', () => {
  const { r, where } = runRecorded('grimm', 'question-t-1.json');
  assert.deepEqual(where['node-outbox'], [], r.stderr);
  assert.match(r.stderr, /moved to done\//);
});

// FF-1: deferUntil handling in the leftover-drafting resume pass.
function runWithDeferUntil(deferUntilValue) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-defer-'));
  const mk = (...p) => { const d = path.join(root, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
  const pkg = mk('pkg');
  fs.symlinkSync(path.join(REAL, 'scripts'), path.join(pkg, 'scripts'));
  fs.rmSync(path.join(pkg, 'scripts'));
  mk('pkg', 'scripts'); mk('pkg', 'src');
  for (const f of fs.readdirSync(path.join(REAL, 'scripts'))) fs.symlinkSync(path.join(REAL, 'scripts', f), path.join(pkg, 'scripts', f));
  for (const f of fs.readdirSync(path.join(REAL, 'src'))) if (f !== 'local-draft.js') fs.symlinkSync(path.join(REAL, 'src', f), path.join(pkg, 'src', f));
  fs.writeFileSync(path.join(pkg, 'src', 'local-draft.js'), "process.stdout.write(process.env.STUB_DRAFT_RESULT + '\\n');\n");
  fs.symlinkSync(path.join(REAL, 'node_modules'), path.join(pkg, 'node_modules'));
  const P = mk('P'); mk('repo'); mk('home');
  for (const d of ['pending', 'adhoc', 'drafting', 'review', 'blocked', 'done']) mk('P', 'queue', d);
  mk('P', 'queue', 'drafting', 'worker-x');
  fs.writeFileSync(path.join(P, 'task-domains.json'), '{}');
  const task = { id: 't-defer', domain: 'default', source: 'trouble_log', title: 't', status: 'drafting', history: [] };
  if (deferUntilValue !== undefined) task.deferUntil = deferUntilValue;
  fs.writeFileSync(path.join(P, 'queue', 'drafting', 'worker-x', 't-defer.json'), JSON.stringify(task));
  const marker = path.join(root, 'mem-marker.json');
  fs.writeFileSync(marker, JSON.stringify({ state: 'ok', seq: 1, at: new Date().toISOString() }));
  const projectsPath = path.join(root, 'projects.json');
  fs.writeFileSync(projectsPath, JSON.stringify([{ repoRoot: path.join(root, 'repo'), pipelineDir: P, domainsPath: path.join(P, 'task-domains.json'), label: 'P' }]));
  const r = spawnSync('bash', [path.join(pkg, 'scripts', 'local-worker.sh'), 'worker-x', '--once'], {
    encoding: 'utf8', timeout: 120000,
    env: { ...process.env, HOME: path.join(root, 'home'), OLLAMA_URL: 'http://127.0.0.1:9', MODEL_URL: 'http://127.0.0.1:9', LOCAL_MODEL: 'x', AGENT_MANAGER_TASK_SOURCES: 'none-such',
      AGENT_MANAGER_PROJECTS_PATH: projectsPath, AGENT_MANAGER_POOL_STATE_PATH: path.join(root, 'pool-state.json'), ORC_TICK_SECS: '2', AGENT_MANAGER_ENDPOINT_PROBE: 'off', AGENT_MANAGER_MEM_PRESSURE_MARKER: marker,
      AGENT_MANAGER_REPO_ROOT: path.join(root, 'repo'), AGENT_MANAGER_PIPELINE_DIR: P, AGENT_MANAGER_DOMAINS_PATH: path.join(P, 'task-domains.json'),
      AGENT_MANAGER_INSTANCES_DIR: path.join(P, 'instances'), STUB_DRAFT_RESULT: JSON.stringify({ succeeded: true }) },
  });
  const where = {};
  for (const d of ['review', 'blocked', 'done']) where[d] = fs.readdirSync(path.join(P, 'queue', d)).filter((f) => f.endsWith('.json'));
  where.drafting = fs.readdirSync(path.join(P, 'queue', 'drafting', 'worker-x'));
  return { r, where };
}

test('FF-1: a drafting record with deferUntil in the past is resumed (picked up by the resume selection)', () => {
  const past = new Date(Date.now() - 60000).toISOString();
  const { where } = runWithDeferUntil(past);
  assert.deepEqual(where.drafting, [], 'past-deferred record was picked up');
  assert.deepEqual(where.review, ['t-defer.json'], 'resumed record went to review/');
});

test('FF-1: a drafting record with deferUntil in the future is NOT resumed (stays in drafting/)', () => {
  const future = new Date(Date.now() + 3600000).toISOString();
  const { where } = runWithDeferUntil(future);
  assert.deepEqual(where.drafting, ['t-defer.json'], 'future-deferred record stays in drafting/');
  assert.deepEqual(where.review, []);
});

test('FF-1: without deferUntil behaviour is unchanged (record is resumed)', () => {
  const { where } = runWithDeferUntil(undefined);
  assert.deepEqual(where.drafting, [], 'record without deferUntil was picked up');
  assert.deepEqual(where.review, ['t-defer.json'], 'resumed record went to review/');
});