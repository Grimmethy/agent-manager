'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
// A draft that failed only because the CLOUD LANE WAS SWITCHED OFF while it held the task (src/ollama-http.js cloudLaneOffError: "cloud lane <id> is switched off:
// no cloud call was made") is the lane going away, not a failure of the task: scripts/local-worker.sh sends the task straight back to pending/ with a history line,
// no draftFailureCount and no block. Every other failed draft is counted as before. The worker runs for real in a sandbox; only src/local-draft.js is replaced by a
// stub that prints the JSON result in STUB_DRAFT_RESULT (every other src entry is a symlink), as in scripts/local-worker-recorded.test.js.
// Run: node --test scripts/local-worker-lane-off-release.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { cloudLaneOffError } = require('../src/ollama-http.js');

const REAL = path.join(__dirname, '..');

// The message the real guard produces, so the worker's pattern is pinned to the real text and cannot drift from it.
const realOffMessage = (id) => cloudLaneOffError('http://127.0.0.1:7480', { AGENT_MANAGER_INSTANCE_ID: id }, { isCloudEndpoint: () => true, isSwitchedOff: () => true }).message;

function run(reason) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-laneoff-'));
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
  fs.writeFileSync(path.join(P, 'queue', 'drafting', 'worker-x', 't-1.json'), JSON.stringify({ id: 't-1', domain: 'default', source: 'trouble_log', title: 't', status: 'drafting', history: [] }));
  const marker = path.join(root, 'mem-marker.json');
  fs.writeFileSync(marker, JSON.stringify({ state: 'ok', seq: 1, at: new Date().toISOString() }));
  const projectsPath = path.join(root, 'projects.json');
  fs.writeFileSync(projectsPath, JSON.stringify([{ repoRoot: path.join(root, 'repo'), pipelineDir: P, domainsPath: path.join(P, 'task-domains.json'), label: 'P' }]));
  const r = spawnSync('bash', [path.join(pkg, 'scripts', 'local-worker.sh'), 'worker-x', '--once'], {
    encoding: 'utf8', timeout: 120000,
    env: { ...process.env, HOME: path.join(root, 'home'), OLLAMA_URL: 'http://127.0.0.1:9', MODEL_URL: 'http://127.0.0.1:9', LOCAL_MODEL: 'x', AGENT_MANAGER_TASK_SOURCES: 'none-such',
      AGENT_MANAGER_PROJECTS_PATH: projectsPath, AGENT_MANAGER_POOL_STATE_PATH: path.join(root, 'pool-state.json'), ORC_TICK_SECS: '2', AGENT_MANAGER_ENDPOINT_PROBE: 'off', AGENT_MANAGER_MEM_PRESSURE_MARKER: marker,
      AGENT_MANAGER_REPO_ROOT: path.join(root, 'repo'), AGENT_MANAGER_PIPELINE_DIR: P, AGENT_MANAGER_DOMAINS_PATH: path.join(P, 'task-domains.json'),
      AGENT_MANAGER_INSTANCES_DIR: path.join(P, 'instances'), STUB_DRAFT_RESULT: JSON.stringify({ succeeded: false, reason }) },
  });
  const where = {};
  for (const d of ['pending', 'review', 'blocked', 'done']) where[d] = fs.readdirSync(path.join(P, 'queue', d)).filter((f) => f.endsWith('.json'));
  where.drafting = fs.readdirSync(path.join(P, 'queue', 'drafting', 'worker-x'));
  const at = (d, f) => JSON.parse(fs.readFileSync(path.join(P, 'queue', d, f), 'utf8'));
  const task = where.pending[0] ? at('pending', where.pending[0]) : where.blocked[0] ? at('blocked', where.blocked[0]) : where.drafting[0] ? at(path.join('drafting', 'worker-x'), where.drafting[0]) : null;
  return { r, where, task };
}

test('a draft that failed because its cloud lane was switched off goes back to pending/ with a history line, no failure count and no block', () => {
  const { r, where, task } = run(`local write-agentic draft failed: ${realOffMessage('worker-cloud2')}`);
  assert.deepEqual(where.pending, ['t-1.json'], r.stderr);
  assert.deepEqual(where.drafting, []);
  assert.deepEqual(where.blocked, []);
  assert.equal(task.draftFailureCount, undefined, 'not counted as a failure');
  assert.equal(task.infraRequeueCount, undefined, 'not counted as an infra round');
  assert.equal(task.draftAttempts, undefined, 'no draft attempt recorded');
  const last = task.history[task.history.length - 1];
  assert.equal(last.stage, 'requeued');
  assert.match(last.detail, /^released: lane switched off \(.*worker-cloud2 is switched off: no cloud call was made.*\) -- no draft attempt recorded, not counted against this task$/);
  assert.match(r.stderr, /cloud lane switched off while drafting t-1 -- released back to pending\//);
});

test('any lane id is recognised (worker-cloud10), not only one', () => {
  const { where } = run(realOffMessage('worker-cloud10'));
  assert.deepEqual(where.pending, ['t-1.json']);
});

// This harness runs a --once tick, so a counted failure is then released to pending/ (scripts/local-worker-once-release.test.js).
test('every other failed draft is counted exactly as before: a generic failure and a refused connection end with draftFailureCount 1, not as a lane-off release', () => {
  for (const reason of ['local write-agentic draft failed: boom', 'local write-agentic draft failed: connect ECONNREFUSED 127.0.0.1:7480', 'cloud lane worker-cloud2 is on: no cloud call was made', 'the machine is switched off: the draft died']) {
    const { where, task } = run(reason);
    assert.deepEqual(where.pending, ['t-1.json'], reason);
    assert.deepEqual(where.drafting, [], reason);
    assert.equal(task.draftFailureCount, 1, reason);
    assert.ok(!task.history.some((h) => /released: lane switched off/.test(String(h.detail))), reason);
  }
});
