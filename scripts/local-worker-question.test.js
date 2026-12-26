'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
// A question a lane claimed, end to end: the real local-worker.sh and local-draft.js, a --once tick in a sandbox. Only the model call is replaced
// (a preload that answers STUB_REPLY and refuses every network connection). local-worker.sh places the record with `question.js settle`, and a
// daemon offers the held questions once when it starts.
// Run: node --test scripts/local-worker-question.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REAL = path.join(__dirname, '..');
const QUEUES = ['pending', 'questions', 'blocked', 'done', 'review'];

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-question-'));
  assert.ok(root.startsWith(os.tmpdir() + path.sep), 'the sandbox must be a temp folder');
  const mk = (...p) => { const d = path.join(root, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
  const P = mk('P'); mk('repo'); mk('home'); mk('skills', 'dev-manager'); mk('skills', 'principles'); mk('skills', 'developer'); mk('P', 'instances');
  for (const d of [...QUEUES, 'adhoc', 'drafting']) mk('P', 'queue', d);
  mk('P', 'queue', 'drafting', 'worker-x');
  fs.writeFileSync(path.join(root, 'skills', 'dev-manager', 'SKILL.md'), '# Dev manager\n');
  fs.writeFileSync(path.join(root, 'skills', 'principles', 'SKILL.md'), '# Principles\n');
  fs.writeFileSync(path.join(root, 'skills', 'developer', 'SKILL.md'), '# Developer\n');
  fs.writeFileSync(path.join(P, 'task-domains.json'), '{}');
  const stub = path.join(root, 'stub.js');
  fs.writeFileSync(stub, [
    "require('net').Socket.prototype.connect = function () { throw new Error('a test may not open a connection'); };",
    // Only the draft process: loading a module here would stop node from running it as another process's main script.
    "if (String(process.argv[1]).endsWith('local-draft.js')) {",
    `  const provider = require(${JSON.stringify(path.join(REAL, 'src', 'model-provider.js'))});`,
    '  provider.providerFor = () => ({ call: async () => ({ response: process.env.STUB_REPLY }) });',
    "  provider.labelFor = () => 'stub-model';",
    '}',
  ].join('\n'));
  const marker = path.join(root, 'mem-marker.json');
  fs.writeFileSync(marker, JSON.stringify({ state: 'ok', seq: 1, at: new Date().toISOString() }));
  const projectsPath = path.join(root, 'projects.json');
  fs.writeFileSync(projectsPath, JSON.stringify([{ repoRoot: path.join(root, 'repo'), pipelineDir: P, domainsPath: path.join(P, 'task-domains.json'), label: 'P' }]));
  const env = {
    PATH: process.env.PATH,
    TMPDIR: os.tmpdir(),
    HOME: path.join(root, 'home'),
    OLLAMA_URL: 'http://127.0.0.1:9',
    MODEL_URL: 'http://127.0.0.1:9',
    LOCAL_MODEL: 'x',
    ORC_TICK_SECS: '2',
    NODE_OPTIONS: `--require ${stub}`,
    QUESTION_ROLE_SKILLS_DIR: path.join(root, 'skills'),
    AGENT_MANAGER_TASK_SOURCES: 'none-such',
    AGENT_MANAGER_ENDPOINT_PROBE: 'off',
    AGENT_MANAGER_MEM_PRESSURE_MARKER: marker,
    AGENT_MANAGER_PROJECTS_PATH: projectsPath,
    AGENT_MANAGER_PROJECTS_REGISTRY_PATH: projectsPath,
    AGENT_MANAGER_POOL_STATE_PATH: path.join(root, 'pool-state.json'),
    AGENT_MANAGER_DISPATCH_QUEUE: path.join(root, 'dispatch-queue.json'),
    AGENT_MANAGER_REPO_ROOT: path.join(root, 'repo'),
    AGENT_MANAGER_PIPELINE_DIR: P,
    AGENT_MANAGER_DOMAINS_PATH: path.join(P, 'task-domains.json'),
    AGENT_MANAGER_INSTANCES_DIR: path.join(P, 'instances'),
  };
  const holds = (id) => QUEUES.filter((d) => fs.existsSync(path.join(P, 'queue', d, `${id}.json`)));
  const read = (d, id) => JSON.parse(fs.readFileSync(path.join(P, 'queue', d, `${id}.json`), 'utf8'));
  return { root, P, env, holds, read };
}

function record(holder, state = 'waiting') {
  const at = '2026-12-20T00:00:00.000Z';
  return {
    id: 'question-port-1',
    domain: 'role_question',
    source: 'role_question',
    title: 'Which port',
    promptContext: { rawText: 'Which port should the page use?' },
    humanQueued: true,
    createdAt: at,
    status: state,
    history: [],
    question: { fromRole: 'developer', chatId: '', holder, state, filedAt: at, since: at, passes: [], answer: null },
  };
}

// The tick resumes the record from the lane's own drafting/ folder, the same path a fresh claim takes.
function tick(box, holder, reply) {
  const task = record(holder);
  fs.writeFileSync(path.join(box.P, 'queue', 'drafting', 'worker-x', `${task.id}.json`), JSON.stringify(task));
  const r = spawnSync('bash', [path.join(REAL, 'scripts', 'local-worker.sh'), 'worker-x', '--once'], {
    encoding: 'utf8',
    env: { ...box.env, STUB_REPLY: JSON.stringify(reply) },
  });
  return { r, id: task.id };
}

test('a suggested answer goes back to pending/ for the CEO', () => {
  const box = sandbox();
  const { r, id } = tick(box, 'dev-manager', { kind: 'other', action: 'answer', answer: 'Use 7420.', basis: 'page' });
  assert.deepEqual(box.holds(id), ['pending'], r.stderr);
  const saved = box.read('pending', id);
  assert.equal(saved.question.holder, 'ceo');
  assert.equal(saved.question.passes[0].by, 'dev-manager (stub-model)');
  assert.equal(saved.terminalDisposition, undefined);
});

test('an owner-only question from a dev-manager goes one step up, to the CEO', () => {
  const box = sandbox();
  const { r, id } = tick(box, 'dev-manager', { kind: 'money', action: 'up', reason: 'r', recommendation: 'no' });
  assert.deepEqual(box.holds(id), ['pending'], r.stderr);
  assert.equal(box.read('pending', id).question.holder, 'ceo');
});

test('an owner-only question from the CEO waits in questions/, where no lane claims it', () => {
  const box = sandbox();
  fs.mkdirSync(path.join(box.root, 'skills', 'ceo'), { recursive: true });
  fs.writeFileSync(path.join(box.root, 'skills', 'ceo', 'SKILL.md'), '# CEO\n');
  const { r, id } = tick(box, 'ceo', { kind: 'money', action: 'up', reason: 'r', recommendation: 'no' });
  assert.deepEqual(box.holds(id), ['questions'], r.stderr);
  assert.equal(box.read('questions', id).question.holder, 'owner');
});

test('a reply that is not valid is counted as a failed attempt and nothing is decided', () => {
  const box = sandbox();
  const { r, id } = tick(box, 'dev-manager', { nonsense: true });
  assert.deepEqual(box.holds(id), ['pending'], r.stderr);
  const saved = box.read('pending', id);
  assert.equal(saved.draftFailureCount, 1);
  assert.equal(saved.question.holder, 'dev-manager');
  assert.equal(saved.question.passes.length, 0);
});

test('after the last attempt the record is blocked with the reason', () => {
  const box = sandbox();
  box.env.DRAFT_FAILURE_RETRY_LIMIT = '1';
  const { r, id } = tick(box, 'dev-manager', { nonsense: true });
  assert.deepEqual(box.holds(id), ['blocked'], r.stderr);
  assert.match(box.read('blocked', id).blockedReason, /the reply has no .*kind/);
});

test('a starting daemon offers the held questions to the lanes; a --once tick does not', () => {
  const box = sandbox();
  const held = path.join(box.P, 'queue', 'questions', 'question-port-1.json');
  fs.writeFileSync(held, JSON.stringify(record('dev-manager')));
  const script = fs.readFileSync(path.join(REAL, 'scripts', 'local-worker.sh'), 'utf8');
  const block = script.match(/^if ! "\$ONCE"; then\n  AGENT_MANAGER_PIPELINE_DIR="\$PIPELINE_DIR" node .*question\.js" release [\s\S]*?\nfi$/m);
  assert.ok(block, 'the release block is in local-worker.sh');
  const run = (once) => spawnSync('bash', ['-c', `ONCE=${once}\n${block[0]}`], {
    encoding: 'utf8',
    env: {
      ...box.env,
      NODE_OPTIONS: '',
      PIPELINE_DIR: box.P,
      PACKAGE_SRC_DIR: path.join(REAL, 'src'),
      LOG_FILE: path.join(box.root, 'lane.log'),
      INSTANCE_ID: 'worker-x',
    },
  });
  run('true');
  assert.deepEqual(box.holds('question-port-1'), ['questions']);
  const r = run('false');
  assert.deepEqual(box.holds('question-port-1'), ['pending'], r.stderr);
});
