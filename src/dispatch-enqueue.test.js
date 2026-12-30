'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// FF-11: src/dispatch-enqueue.js and its callers in src/queue-adhoc-task.js and scripts/dispatch-enqueue.js.
// Every test works in a temp dir: its own projects.json (AGENT_MANAGER_PROJECTS_REGISTRY_PATH) and its own dispatch queue
// (AGENT_MANAGER_DISPATCH_QUEUE), so the live queue is never touched.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { enqueueTask, enqueueReleasedDependents, resolveRegisteredProject } = require('./dispatch-enqueue.js');
const { queueAdhocTask } = require('./queue-adhoc-task.js');
const { readQueue } = require('./dispatch-queue-store.js');

const CLI = path.join(__dirname, '..', 'scripts', 'dispatch-enqueue.js');

function setup() {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'dispatch-enqueue-'));
  const projects = [];
  for (const label of ['projA', 'projB']) {
    const repoRoot = path.join(root, label);
    const pipelineDir = path.join(root, `${label}-pipeline`);
    fs.mkdirSync(repoRoot, { recursive: true });
    fs.mkdirSync(path.join(pipelineDir, 'queue', 'adhoc'), { recursive: true });
    fs.mkdirSync(path.join(pipelineDir, 'queue', 'pending'), { recursive: true });
    fs.mkdirSync(path.join(pipelineDir, 'queue', 'done'), { recursive: true });
    fs.writeFileSync(path.join(pipelineDir, 'task-domains.json'), JSON.stringify({ adhoc: {} }));
    projects.push({ label, repoRoot, pipelineDir, domainsPath: path.join(pipelineDir, 'task-domains.json'), pool: true });
  }
  const registry = path.join(root, 'projects.json');
  fs.writeFileSync(registry, JSON.stringify(projects));
  const queue = path.join(root, 'state', 'dispatch-queue.json');
  const saved = {
    q: process.env.AGENT_MANAGER_DISPATCH_QUEUE,
    r: process.env.AGENT_MANAGER_PROJECTS_REGISTRY_PATH,
    o: process.env.AGENT_MANAGER_DISPATCH_ENQUEUE,
  };
  process.env.AGENT_MANAGER_DISPATCH_QUEUE = queue;
  process.env.AGENT_MANAGER_PROJECTS_REGISTRY_PATH = registry;
  delete process.env.AGENT_MANAGER_DISPATCH_ENQUEUE;
  const restore = () => {
    for (const [k, v] of [['AGENT_MANAGER_DISPATCH_QUEUE', saved.q], ['AGENT_MANAGER_PROJECTS_REGISTRY_PATH', saved.r], ['AGENT_MANAGER_DISPATCH_ENQUEUE', saved.o]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  };
  const [A, B] = projects;
  return { root, A, B, queue, registry, restore, history: path.join(root, 'state', 'dispatch-queue-history.log') };
}

function file(p, title, extra = {}) {
  return queueAdhocTask({ title, promptContext: { rawText: title }, domain: 'adhoc', ...extra }, { pipelineDir: p.pipelineDir, domainsPath: p.domainsPath });
}

function entriesFor(taskId) {
  return readQueue().filter((e) => e.taskId === taskId);
}

test('filing in a second registered project adds one entry with that project', () => {
  const t = setup();
  try {
    const { record } = file(t.B, 'second project task');
    const entries = entriesFor(record.id);
    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0].project, t.B.repoRoot);
    assert.deepStrictEqual(entries[0].laneTypes, ['ornith', 'node']);
    assert.strictEqual(entries[0].size, 'normal');
    assert.strictEqual(entries[0].reason, 'enqueued: filing');
    assert.strictEqual(entries[0].claimedBy, undefined);
  } finally { t.restore(); }
});

test('a premium filing gets the haiku lane type too', () => {
  const t = setup();
  try {
    const { record } = file(t.A, 'premium task', { premiumPriority: true });
    assert.deepStrictEqual(entriesFor(record.id)[0].laneTypes, ['ornith', 'haiku', 'node']);
  } finally { t.restore(); }
});

test('filing into an unregistered pipeline dir adds nothing', () => {
  const t = setup();
  try {
    const stray = path.join(t.root, 'scratch-pipeline');
    fs.mkdirSync(stray, { recursive: true });
    fs.writeFileSync(path.join(stray, 'task-domains.json'), JSON.stringify({ adhoc: {} }));
    const { record } = queueAdhocTask({ title: 'scratch', promptContext: { rawText: 'x' }, domain: 'adhoc' }, { pipelineDir: stray, domainsPath: path.join(stray, 'task-domains.json') });
    assert.strictEqual(fs.existsSync(path.join(stray, 'queue', 'adhoc', `${record.id}.json`)), true);
    assert.strictEqual(fs.existsSync(t.queue), false);
    assert.deepStrictEqual(enqueueTask(record.id, stray), { added: false, reason: 'unregistered project' });
  } finally { t.restore(); }
});

test('the project can be named by label, repo root or pipeline dir', () => {
  const t = setup();
  try {
    for (const name of ['projB', t.B.repoRoot, t.B.pipelineDir]) assert.strictEqual(resolveRegisteredProject(name).repoRoot, t.B.repoRoot);
    assert.strictEqual(resolveRegisteredProject('nope'), null);
  } finally { t.restore(); }
});

test('requeue and needs-clarification events add one entry each, tagged with the event', () => {
  const t = setup();
  try {
    assert.strictEqual(enqueueTask('T-requeue', t.A.pipelineDir, { event: 'requeue' }).added, true);
    assert.strictEqual(enqueueTask('T-nc', t.B.pipelineDir, { event: 'needs-clarification answered' }).added, true);
    assert.strictEqual(entriesFor('T-requeue')[0].reason, 'enqueued: requeue');
    assert.strictEqual(entriesFor('T-nc')[0].reason, 'enqueued: needs-clarification answered');
    assert.strictEqual(entriesFor('T-nc')[0].project, t.B.repoRoot);
    assert.match(fs.readFileSync(t.history, 'utf8'), /enqueued on requeue: T-requeue \(projA\)/);
  } finally { t.restore(); }
});

test('no duplicates: a second enqueue of the same task leaves one entry', () => {
  const t = setup();
  try {
    const { record } = file(t.A, 'dup task');
    assert.deepStrictEqual(enqueueTask(record.id, 'projA', { event: 'requeue' }), { added: false, reason: 'already queued' });
    assert.strictEqual(entriesFor(record.id).length, 1);
    assert.strictEqual(readQueue().length, 1);
  } finally { t.restore(); }
});

test('a busy lock is not waited for: nothing is written and the skip is logged', () => {
  const t = setup();
  try {
    fs.mkdirSync(path.dirname(t.queue), { recursive: true });
    fs.writeFileSync(path.join(path.dirname(t.queue), 'dispatch-queue.lock'), '');
    assert.deepStrictEqual(enqueueTask('T-busy', 'projA', { event: 'requeue' }), { added: false, reason: 'lock busy' });
    assert.strictEqual(fs.existsSync(t.queue), false);
    assert.match(fs.readFileSync(t.history, 'utf8'), /enqueue skipped \(lock busy\) on requeue: T-busy/);
    assert.strictEqual(fs.existsSync(path.join(path.dirname(t.queue), 'dispatch-queue.lock')), true, 'someone else\'s lock is left alone');
  } finally { t.restore(); }
});

test('the lock is released after an enqueue', () => {
  const t = setup();
  try {
    enqueueTask('T-1', 'projA');
    assert.strictEqual(fs.existsSync(path.join(path.dirname(t.queue), 'dispatch-queue.lock')), false);
    assert.strictEqual(enqueueTask('T-2', 'projA').added, true);
  } finally { t.restore(); }
});

test('a task with an unmerged dependency gets its entry when the dependency merges', () => {
  const t = setup();
  try {
    const dep = file(t.A, 'the dependency').record;
    const waiting = file(t.A, 'waits on it', { dependsOn: [dep.id] }).record;
    assert.strictEqual(entriesFor(waiting.id).length, 0, 'no entry while the dependency is not merged');
    assert.deepStrictEqual(enqueueTask(waiting.id, 'projA', { event: 'requeue' }), { added: false, reason: 'waiting on dependencies' });
    // Not merged yet: the merge hook adds nothing.
    assert.deepStrictEqual(enqueueReleasedDependents(dep.id, t.A.pipelineDir), [{ taskId: waiting.id, added: false, reason: 'waiting on dependencies' }]);
    // The dependency merges: its done record gets mergedAt (what the dashboard's merge stamp writes).
    fs.writeFileSync(path.join(t.A.pipelineDir, 'queue', 'done', `${dep.id}.json`), JSON.stringify({ id: dep.id, mergedAt: '2026-12-08T13:00:00Z', terminalDisposition: 'merged' }));
    fs.unlinkSync(path.join(t.A.pipelineDir, 'queue', 'adhoc', `${dep.id}.json`));
    const results = enqueueReleasedDependents(dep.id, t.A.pipelineDir);
    assert.deepStrictEqual(results, [{ taskId: waiting.id, added: true, reason: undefined }]);
    const e = entriesFor(waiting.id);
    assert.strictEqual(e.length, 1);
    assert.strictEqual(e[0].reason, `enqueued: dependency cleared (${dep.id})`);
    assert.strictEqual(e[0].project, t.A.repoRoot);
  } finally { t.restore(); }
});

test('a task with two dependencies waits for both; one merged is not enough', () => {
  const t = setup();
  try {
    fs.writeFileSync(path.join(t.A.pipelineDir, 'queue', 'pending', 'W.json'), JSON.stringify({ id: 'W', dependsOn: ['D1', 'D2'], premiumPriority: true }));
    fs.writeFileSync(path.join(t.A.pipelineDir, 'queue', 'done', 'D1.json'), JSON.stringify({ id: 'D1', mergedAt: '2026-12-08T13:00:00Z' }));
    assert.deepStrictEqual(enqueueReleasedDependents('D1', 'projA'), [{ taskId: 'W', added: false, reason: 'waiting on dependencies' }]);
    fs.writeFileSync(path.join(t.A.pipelineDir, 'queue', 'done', 'D2.json'), JSON.stringify({ id: 'D2', mergedAt: '2026-12-08T13:05:00Z' }));
    assert.strictEqual(enqueueReleasedDependents('D2', 'projA')[0].added, true);
    assert.deepStrictEqual(entriesFor('W')[0].laneTypes, ['ornith', 'haiku', 'node'], 'premium comes from the record');
    // A task that does not name the merged id is not touched, even when its own dependency is merged too (that merge is its trigger, not this one).
    fs.writeFileSync(path.join(t.A.pipelineDir, 'queue', 'pending', 'X.json'), JSON.stringify({ id: 'X' }));
    fs.writeFileSync(path.join(t.A.pipelineDir, 'queue', 'pending', 'Y.json'), JSON.stringify({ id: 'Y', dependsOn: ['D1'] }));
    assert.deepStrictEqual(enqueueReleasedDependents('D2', 'projA'), [{ taskId: 'W', added: false, reason: 'already queued' }]);
    assert.strictEqual(entriesFor('X').length, 0);
    assert.strictEqual(entriesFor('Y').length, 0);
  } finally { t.restore(); }
});

test('AGENT_MANAGER_DISPATCH_ENQUEUE=off makes every call a no-op', () => {
  const t = setup();
  try {
    process.env.AGENT_MANAGER_DISPATCH_ENQUEUE = 'off';
    const { record } = file(t.A, 'switched off');
    assert.strictEqual(fs.existsSync(t.queue), false);
    assert.deepStrictEqual(enqueueTask(record.id, 'projA'), { added: false, reason: 'switched off' });
    assert.deepStrictEqual(enqueueReleasedDependents('D', 'projA'), []);
  } finally { t.restore(); }
});

test('CLI: running it twice for T1 projB leaves exactly one entry with that project; --dependents-of works too', () => {
  const t = setup();
  try {
    const env = { ...process.env };
    const run = (args) => spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8' });
    const first = run(['T1', 'projB', '--event', 'requeue']);
    assert.strictEqual(first.status, 0, first.stderr);
    assert.deepStrictEqual(JSON.parse(first.stdout), { taskId: 'T1', added: true, reason: null });
    const second = run(['T1', 'projB']);
    assert.deepStrictEqual(JSON.parse(second.stdout), { taskId: 'T1', added: false, reason: 'already queued' });
    const entries = entriesFor('T1');
    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0].project, t.B.repoRoot);
    assert.strictEqual(entries[0].reason, 'enqueued: requeue');
    const prem = run(['T2', t.B.pipelineDir, '--premium']);
    assert.strictEqual(JSON.parse(prem.stdout).added, true);
    assert.deepStrictEqual(entriesFor('T2')[0].laneTypes, ['ornith', 'haiku', 'node']);
    fs.writeFileSync(path.join(t.B.pipelineDir, 'queue', 'adhoc', 'W2.json'), JSON.stringify({ id: 'W2', dependsOn: ['M'] }));
    fs.writeFileSync(path.join(t.B.pipelineDir, 'queue', 'done', 'M.json'), JSON.stringify({ id: 'M', mergedAt: '2026-12-08T13:00:00Z' }));
    const deps = run(['--dependents-of', 'M', t.B.pipelineDir]);
    assert.strictEqual(deps.status, 0, deps.stderr);
    assert.strictEqual(JSON.parse(deps.stdout).results[0].added, true);
    assert.strictEqual(entriesFor('W2').length, 1);
    assert.strictEqual(run(['T1']).status, 2, 'missing project is a usage error');
  } finally { t.restore(); }
});

test('no timer, poll or retry loop in the enqueue code', () => {
  for (const f of [path.join(__dirname, 'dispatch-enqueue.js'), CLI, path.join(__dirname, 'failure-case.js')]) {
    assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /setInterval|setTimeout|while\s*\(\s*true/);
  }
});

test('a question gets no node lane type', () => {
  const t = setup();
  try {
    const record = { id: 'question-q-1', source: 'role_question' };
    fs.writeFileSync(path.join(t.A.pipelineDir, 'queue', 'pending', `${record.id}.json`), JSON.stringify(record));
    assert.strictEqual(enqueueTask(record.id, 'projA').added, true);
    assert.deepStrictEqual(entriesFor(record.id)[0].laneTypes, ['ornith']);
  } finally { t.restore(); }
});
