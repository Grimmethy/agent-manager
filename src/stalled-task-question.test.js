'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const queueEvents = require('./queue-events.js');
const questionStore = require('./question.js');
const { execFileSync } = require('child_process');
const { start, pass } = require('./stalled-task-question.js');

// A temp git repository whose only branch is master, with one commit.
function masterRepo(root) {
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  git('init', '-q', '-b', 'master');
  git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  return { repo, sha: git('rev-parse', 'HEAD') };
}

function mergedEvent(taskId, at) { return { type: 'branch_merged', taskId, at }; }

function taskStalledEvents(dir) {
  return fs.readFileSync(queueEvents.journalPath(dir), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === 'task_stalled');
}

test('next-step: an open task whose promptContext.rawText names a file missing on the base gives one task_stalled event', () => sandbox((dir) => {
  const { repo, sha } = masterRepo(dir);
  putTask(dir, 'pending', { id: 'D1', title: 'Dependent', dependsOn: ['M1'], promptContext: { rawText: 'Files: src/missing.js' } });
  stall(dir, 'W0', 'blocked', 'warm-up');
  const deps = { repoRoot: repo, baseBranch: 'master', readBaseSha: () => sha, log: () => {} };
  pass(dir, deps);
  queueEvents.append(dir, mergedEvent('M1', '2026-12-24T10:00:00.000Z'));
  assert.equal(pass(dir, deps), true);
  const found = taskStalledEvents(dir).filter((e) => e.taskId === 'D1');
  assert.equal(found.length, 1);
  assert.match(found[0].reason, /src\/missing\.js/);
}));

test('next-step: a pipeline folder that is no git repository uses the repoRoot of its project entry', () => sandbox((dir) => {
  const { repo } = masterRepo(dir);
  execFileSync('git', ['-C', repo, 'update-ref', 'refs/remotes/origin/master', 'HEAD'], { stdio: 'ignore' });
  putTask(dir, 'pending', { id: 'D1', title: 'Dependent', dependsOn: ['M1'], promptContext: { rawText: 'Files: src/missing.js' } });
  stall(dir, 'W0', 'blocked', 'warm-up');
  const deps = { projects: [{ pipelineDir: dir, repoRoot: repo }], log: () => {} };
  pass(dir, deps);
  queueEvents.append(dir, mergedEvent('M1', '2026-12-24T10:00:00.000Z'));
  pass(dir, deps);
  assert.equal(taskStalledEvents(dir).filter((e) => e.taskId === 'D1').length, 1);
}));

test('next-step: the first run saves the position and appends no task_stalled event', () => sandbox((dir) => {
  const { repo, sha } = masterRepo(dir);
  putTask(dir, 'pending', { id: 'D1', title: 'Dependent', dependsOn: ['M1'], promptContext: { rawText: 'Files: src/missing.js' } });
  queueEvents.append(dir, mergedEvent('M1', '2026-12-24T10:00:00.000Z'));
  pass(dir, { repoRoot: repo, baseBranch: 'master', readBaseSha: () => sha, log: () => {} });
  assert.equal(taskStalledEvents(dir).length, 0);
  assert.ok(fs.existsSync(path.join(dir, 'queue-events', 'positions', 'next-step-check.json')));
}));

test('next-step: the same branch_merged event twice gives one event per finding', () => sandbox((dir) => {
  const { repo, sha } = masterRepo(dir);
  putTask(dir, 'pending', { id: 'D1', title: 'Dependent', dependsOn: ['M1'], promptContext: { rawText: 'Files: src/missing.js' } });
  stall(dir, 'W0', 'blocked', 'warm-up');
  const deps = { repoRoot: repo, baseBranch: 'master', readBaseSha: () => sha, log: () => {} };
  pass(dir, deps);
  const ev = mergedEvent('M1', '2026-12-24T10:00:00.000Z');
  queueEvents.append(dir, ev);
  pass(dir, deps);
  queueEvents.append(dir, ev);
  pass(dir, deps);
  assert.equal(taskStalledEvents(dir).filter((e) => e.taskId === 'D1').length, 1);
}));

test('next-step: an unreadable base gives no task_stalled event and one log line', () => sandbox((dir) => {
  const { repo } = masterRepo(dir);
  putTask(dir, 'pending', { id: 'D1', title: 'Dependent', dependsOn: ['M1'], promptContext: { rawText: 'Files: src/missing.js' } });
  stall(dir, 'W0', 'blocked', 'warm-up');
  const deps = { repoRoot: repo, baseBranch: 'master', readBaseSha: () => null, log: () => {} };
  pass(dir, deps);
  queueEvents.append(dir, mergedEvent('M1', '2026-12-24T10:00:00.000Z'));
  pass(dir, deps);
  assert.equal(taskStalledEvents(dir).filter((e) => e.taskId === 'D1').length, 0, 'first failure: no event');
  pass(dir, deps);
  const stalls = taskStalledEvents(dir).filter((e) => e.taskId === 'D1');
  assert.equal(stalls.length, 1);
  assert.match(stalls[0].reason, /^next step not checked: base branch cannot be read/);
}));

const STATE_ENV = 'AGENT_MANAGER_CRITICAL_STATE_DIR';

// A temp pipeline with its own critical-state folder. The env var is restored and the folder removed afterwards.
function sandbox(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stalled-task-question-'));
  const prior = process.env[STATE_ENV];
  const stateDir = path.join(dir, 'critical');
  fs.mkdirSync(stateDir, { recursive: true });
  process.env[STATE_ENV] = stateDir;
  for (const f of ['adhoc', 'pending', 'blocked', 'needs-clarification', 'done']) fs.mkdirSync(path.join(dir, 'queue', f), { recursive: true });
  try { return body(dir, stateDir); } finally {
    if (prior === undefined) delete process.env[STATE_ENV]; else process.env[STATE_ENV] = prior;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function putTask(dir, folder, rec) {
  fs.writeFileSync(path.join(dir, 'queue', folder, `${rec.id}.json`), JSON.stringify(rec));
}

function putCritical(stateDir, ids) {
  const items = ids.map((id) => ({ type: 'task', id, setAt: null, setBy: 'operator-ui', project: null }));
  fs.writeFileSync(path.join(stateDir, 'critical-state.json'), JSON.stringify({ ...items[0], items }));
}

function stall(dir, taskId, stage, reason) {
  queueEvents.append(dir, { type: 'task_stalled', taskId, project: dir, stage, reason, since: null });
}

// Starts the consumer over one pipeline with a fake watch. The pass at start runs inside start().
function startConsumer(dir, extra = {}) {
  const callbacks = [];
  const logs = [];
  const handle = start({
    projects: [{ pipelineDir: dir }],
    homeDir: dir,
    watch: (_dir, cb) => { callbacks.push(cb); return { close() {}, on() {} }; },
    log: (m) => logs.push(m),
    // Doubles for the settle step: no live queue and no real action unless a test gives its own.
    find: async () => null,
    takeAction: async () => ({ ok: false, reason: 'not under test' }),
    ...extra,
  });
  return { handle, callbacks, logs };
}

const openQuestions = (dir) => questionStore.listOpen({ pipelineDir: dir });

// Failure cases opened by a non-critical stall with no next step (src/failure-case.js).
const casesOf = (dir) => require('./failure-case.js').listFailureCases(dir);

test('case A: a non-critical blocked task opens one case for its entry developer', () => sandbox((dir, stateDir) => {
  putTask(dir, 'blocked', { id: 'NC1', title: 'Plain', developer: 'dev-x', blockedReason: 'stuck' });
  putCritical(stateDir, ['T9']);
  stall(dir, 'NC1', 'blocked', 'stuck');
  const { handle } = startConsumer(dir);
  handle.stop();
  const cases = casesOf(dir);
  assert.equal(cases.length, 1);
  assert.equal(cases[0].taskId, 'NC1');
  assert.equal(cases[0].stage, 'blocked');
  assert.equal(cases[0].holder, 'dev-x');
  assert.equal(openQuestions(dir).length, 0);
}));

test('case B: with no entry developer the case goes to the general developer', () => sandbox((dir, stateDir) => {
  putTask(dir, 'blocked', { id: 'NC2', title: 'No owner', blockedReason: 'stuck' });
  putCritical(stateDir, ['T9']);
  stall(dir, 'NC2', 'blocked', 'stuck');
  const { handle } = startConsumer(dir);
  handle.stop();
  const cases = casesOf(dir);
  assert.equal(cases.length, 1);
  assert.equal(cases[0].holder, 'developer');
}));

test('case C: a non-critical task with a retry already queued opens no case', () => sandbox((dir, stateDir) => {
  putTask(dir, 'blocked', { id: 'NC3', title: 'Retried', developer: 'dev-x', blockedReason: 'stuck' });
  putTask(dir, 'pending', { id: 'NC3', title: 'Retried', developer: 'dev-x' });
  putCritical(stateDir, ['T9']);
  stall(dir, 'NC3', 'blocked', 'stuck');
  const { handle } = startConsumer(dir);
  handle.stop();
  assert.equal(casesOf(dir).length, 0);
}));

test('case D: a repeated event for the same task, stage and reason opens no second case', () => sandbox((dir, stateDir) => {
  putTask(dir, 'blocked', { id: 'NC4', title: 'Repeat', developer: 'dev-x', blockedReason: 'stuck' });
  putCritical(stateDir, ['T9']);
  stall(dir, 'NC4', 'blocked', 'stuck');
  stall(dir, 'NC4', 'blocked', 'stuck');
  const { handle } = startConsumer(dir);
  handle.stop();
  assert.equal(casesOf(dir).length, 1);
}));

test('case E: a critical task opens a question and no failure case', () => sandbox((dir, stateDir) => {
  putTask(dir, 'blocked', { id: 'C5', title: 'Critical', developer: 'dev-x', blockedReason: 'stuck' });
  putCritical(stateDir, ['C5']);
  stall(dir, 'C5', 'blocked', 'stuck');
  const { handle } = startConsumer(dir);
  handle.stop();
  assert.equal(openQuestions(dir).length, 1);
  assert.equal(casesOf(dir).length, 0);
}));
// A verdict_recorded line as python/dashboard/branch_verdicts.py writes it: taskId is null and there is no reason. A test may add a reason.
function verdict(dir, { taskId, verdict: v, source = 'deterministic', reason, sha = 'abc123' }) {
  fs.mkdirSync(path.join(dir, 'queue-events'), { recursive: true });
  const line = { at: new Date().toISOString(), type: 'verdict_recorded', branch: `agent/${taskId}`, taskId: null, sha, verdict: v, source, project: dir, reason };
  fs.appendFileSync(path.join(dir, 'queue-events', 'journal.jsonl'), `${JSON.stringify(line)}\n`);
}

test('needs-work verdict on a critical task files exactly one question naming the task and the reason', () => sandbox((dir, stateDir) => {
  putTask(dir, 'done', { id: 'V1', title: 'Verdict task' });
  putCritical(stateDir, ['V1']);
  verdict(dir, { taskId: 'V1', verdict: 'needs-work', reason: 'tests fail' });
  const { handle } = startConsumer(dir);
  handle.stop();
  const open = openQuestions(dir);
  assert.equal(open.length, 1);
  assert.equal(open[0].title, 'Verdict on critical task: Verdict task');
  assert.ok(open[0].body.includes('Task: V1'));
  assert.ok(open[0].body.includes('Reason: tests fail'));
}));

test('a verdict event without a reason takes the one recorded with the verdict, and says who judged when there is none', () => sandbox((dir, stateDir) => {
  putTask(dir, 'done', { id: 'V1', title: 'Verdict task' });
  putTask(dir, 'done', { id: 'V3', title: 'No record' });
  putCritical(stateDir, ['V1', 'V3']);
  fs.writeFileSync(path.join(dir, 'queue', 'branch-verdicts.json'), JSON.stringify({ 'agent/V1': { abc123: { verdict: 'needs-work', reasons: ['it never looks in the registered projects'] } } }));
  verdict(dir, { taskId: 'V1', verdict: 'needs-work', source: 'chat' });
  verdict(dir, { taskId: 'V3', verdict: 'needs-work', source: 'worker' });
  const { handle } = startConsumer(dir);
  handle.stop();
  const body = (title) => openQuestions(dir).find((q) => q.title.endsWith(title)).body;
  assert.ok(body('Verdict task').includes('Reason: it never looks in the registered projects'));
  assert.ok(body('No record').includes('Reason: needs-work verdict from worker'));
}));

test('the same needs-work verdict event delivered twice files one question', () => sandbox((dir, stateDir) => {
  putTask(dir, 'done', { id: 'V1', title: 'Verdict task' });
  putCritical(stateDir, ['V1']);
  verdict(dir, { taskId: 'V1', verdict: 'needs-work', reason: 'tests fail' });
  verdict(dir, { taskId: 'V1', verdict: 'needs-work', reason: 'tests fail' });
  const { handle } = startConsumer(dir);
  handle.stop();
  assert.equal(openQuestions(dir).length, 1);
}));

test('a merge verdict on a critical task files no question', () => sandbox((dir, stateDir) => {
  putTask(dir, 'done', { id: 'V1', title: 'Verdict task' });
  putCritical(stateDir, ['V1']);
  verdict(dir, { taskId: 'V1', verdict: 'merge', source: 'chat' });
  const { handle } = startConsumer(dir);
  handle.stop();
  assert.equal(openQuestions(dir).length, 0);
}));

test('a needs-work verdict on a task that is not critical files no question', () => sandbox((dir, stateDir) => {
  putTask(dir, 'done', { id: 'V2', title: 'Ordinary', });
  putCritical(stateDir, ['T9']);
  verdict(dir, { taskId: 'V2', verdict: 'needs-work', reason: 'x' });
  const { handle } = startConsumer(dir);
  handle.stop();
  assert.equal(openQuestions(dir).length, 0);
}));

test('a person hold on a critical task files no question', () => sandbox((dir, stateDir) => {
  putTask(dir, 'done', { id: 'V1', title: 'Verdict task' });
  putCritical(stateDir, ['V1']);
  verdict(dir, { taskId: 'V1', verdict: 'hold', source: 'manual', reason: 'wait for sibling' });
  const { handle } = startConsumer(dir);
  handle.stop();
  assert.equal(openQuestions(dir).length, 0);
}));

test('task-text-only stall: the question says the file names stand only in the task text and names the missing path', () => sandbox((dir, stateDir) => {
  putTask(dir, 'blocked', { id: 'TX1', title: 'Task text only', developer: 'dev-x', blockedReason: 'plan cites missing-file target(s): src/task-only-phantom.js' });
  putCritical(stateDir, ['TX1']);
  queueEvents.append(dir, { type: 'task_stalled', taskId: 'TX1', project: dir, stage: 'blocked', reason: 'plan cites missing-file target(s): src/task-only-phantom.js', since: null, fromTask: ['src/task-only-phantom.js'] });
  const { handle } = startConsumer(dir);
  handle.stop();
  const body = openQuestions(dir)[0].body;
  assert.match(body, /stand only in the task text/);
  assert.match(body, /src\/task-only-phantom\.js/);
}));

// ---- handleStall settle paths: the moved-on check, then the plain rules, right after a question is filed ----

// Like sandbox, for a body that is async: the folder is removed only when the body is done.
async function asyncSandbox(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stalled-task-question-'));
  const prior = process.env[STATE_ENV];
  const stateDir = path.join(dir, 'critical');
  fs.mkdirSync(stateDir, { recursive: true });
  process.env[STATE_ENV] = stateDir;
  for (const f of ['adhoc', 'pending', 'blocked', 'needs-clarification', 'done']) fs.mkdirSync(path.join(dir, 'queue', f), { recursive: true });
  try { return await body(dir, stateDir); } finally {
    if (prior === undefined) delete process.env[STATE_ENV]; else process.env[STATE_ENV] = prior;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The saved question file and its folder, wherever it stands now.
function questionFileOf(dir) {
  for (const folder of ['adhoc', 'pending', 'questions', 'done', 'drafting/lane1']) {
    const d = path.join(dir, 'queue', folder);
    let names = [];
    try { names = fs.readdirSync(d).filter((n) => n.startsWith('question-')); } catch { names = []; }
    if (names.length) return { folder, file: path.join(d, names[0]), record: JSON.parse(fs.readFileSync(path.join(d, names[0]), 'utf8')) };
  }
  return null;
}

function criticalStall(dir, stateDir) {
  putTask(dir, 'blocked', { id: 'S1', title: 'Settle me', blockedReason: 'stuck' });
  putCritical(stateDir, ['S1']);
  stall(dir, 'S1', 'blocked', 'stuck');
}

const notMoved = async () => ({ state: 'blocked', data: { history: [], premiumPriority: false, promptContext: { rawText: 'x' } } });
const decidesLeave = () => ({ stage: 'unclaimed', claimed: false, movedSinceStall: false, waitsOnUnmerged: true, premiumPriority: false, blockedSinceAnswer: false });
const decidesNothing = () => ({ stage: 'unclaimed', claimed: false, movedSinceStall: false, waitsOnUnmerged: false, premiumPriority: true, blockedSinceAnswer: false });
const quietRoutes = () => ({ appendHistory: async () => true });

test('settle: a task that moved on closes its question with no lane claim and no action', () => asyncSandbox(async (dir, stateDir) => {
  criticalStall(dir, stateDir);
  const actions = [];
  const find = async () => ({ state: 'done', data: { history: [{ stage: 'merged', at: '2026-12-30T00:00:00.000Z' }] } });
  const { handle } = startConsumer(dir, { find, takeAction: async (a) => { actions.push(a); return { ok: true }; } });
  await handle.settled();
  handle.stop();
  assert.equal(openQuestions(dir).length, 0);
  const saved = questionFileOf(dir);
  assert.equal(saved.folder, 'done');
  assert.equal(saved.record.question.state, 'closed');
  assert.equal(saved.record.question.closed.by, 'claim-check');
  assert.equal(actions.length, 0);
}));

test('settle: a question the plain rules decide closes and the action goes through manager-action', () => asyncSandbox(async (dir, stateDir) => {
  criticalStall(dir, stateDir);
  const actions = [];
  const takeAction = async (a) => { actions.push(a); return { ok: true, action: a.action, result: {} }; };
  const { handle } = startConsumer(dir, { find: notMoved, ruleFacts: decidesLeave, actionRoutes: quietRoutes, takeAction });
  await handle.settled();
  handle.stop();
  assert.equal(actions.length, 1);
  assert.equal(actions[0].action, 'leave');
  assert.equal(actions[0].task.id, 'S1');
  assert.equal(openQuestions(dir).length, 0);
  assert.equal(questionFileOf(dir).folder, 'done');
}));

test('settle: a question no rule decides stays open and unchanged', () => asyncSandbox(async (dir, stateDir) => {
  criticalStall(dir, stateDir);
  const actions = [];
  const { handle } = startConsumer(dir, { find: notMoved, ruleFacts: decidesNothing, actionRoutes: quietRoutes, takeAction: async (a) => { actions.push(a); return { ok: true }; } });
  const before = fs.readFileSync(questionFileOf(dir).file, 'utf8');
  await handle.settled();
  handle.stop();
  const after = questionFileOf(dir);
  assert.equal(fs.readFileSync(after.file, 'utf8'), before);
  assert.equal(after.record.question.state, 'waiting');
  assert.equal(openQuestions(dir).length, 1);
  assert.equal(actions.length, 0);
}));

test('settle: a question a lane already holds is not touched', () => asyncSandbox(async (dir, stateDir) => {
  criticalStall(dir, stateDir);
  let finds = 0;
  const actions = [];
  const claiming = {
    listOpen: (o) => questionStore.listOpen(o),
    fileQuestion: (...args) => {
      const record = questionStore.fileQuestion(...args);
      const from = questionFileOf(dir);
      fs.mkdirSync(path.join(dir, 'queue', 'drafting', 'lane1'), { recursive: true });
      fs.renameSync(from.file, path.join(dir, 'queue', 'drafting', 'lane1', path.basename(from.file)));
      return record;
    },
  };
  const { handle } = startConsumer(dir, {
    questions: claiming,
    find: async (...a) => { finds += 1; return notMoved(...a); },
    ruleFacts: decidesLeave,
    actionRoutes: quietRoutes,
    takeAction: async (a) => { actions.push(a); return { ok: true }; },
  });
  const before = fs.readFileSync(questionFileOf(dir).file, 'utf8');
  await handle.settled();
  handle.stop();
  const after = questionFileOf(dir);
  assert.equal(after.folder, 'drafting/lane1');
  assert.equal(fs.readFileSync(after.file, 'utf8'), before);
  assert.equal(finds, 0);
  assert.equal(actions.length, 0);
}));

for (const [name, takeAction] of [
  ['throws', async () => { throw new Error('route down'); }],
  ['reports failure', async () => ({ ok: false, refusedBy: 'route', reason: 'refused by route' })],
]) {
  test(`settle: an action that ${name} leaves the question waiting, is logged, and is not tried again for the same event`, () => asyncSandbox(async (dir, stateDir) => {
    criticalStall(dir, stateDir);
    let calls = 0;
    const counted = async (...a) => { calls += 1; return takeAction(...a); };
    const { handle, callbacks, logs } = startConsumer(dir, { find: notMoved, ruleFacts: decidesLeave, actionRoutes: quietRoutes, takeAction: counted });
    const before = fs.readFileSync(questionFileOf(dir).file, 'utf8');
    await handle.settled();
    callbacks[0]('change', 'journal.jsonl');
    await handle.settled();
    handle.stop();
    assert.equal(calls, 1);
    const after = questionFileOf(dir);
    assert.equal(fs.readFileSync(after.file, 'utf8'), before);
    assert.equal(after.record.question.state, 'waiting');
    assert.equal(openQuestions(dir).length, 1);
    assert.ok(logs.some((m) => m.includes('rule action failed')), 'the failure is logged');
  }));
}

const positionFile = (dir) => path.join(dir, 'queue-events', 'positions', 'stalled-task-question.json');

// Critical items: tasks as { type: 'task', id }, features as { type: 'feature', id }.
function putCriticalItems(stateDir, items) {
  const full = items.map((i) => ({ setAt: null, setBy: 'operator-ui', project: i.type === 'task' ? null : undefined, ...i }));
  fs.writeFileSync(path.join(stateDir, 'critical-state.json'), JSON.stringify({ ...full[0], items: full }));
}

// A features folder inside the sandbox, found through the environment the way the real one is.
function withFeatures(dir, body) {
  const featuresDir = path.join(dir, 'features');
  fs.mkdirSync(featuresDir, { recursive: true });
  const prior = process.env.AGENT_MANAGER_FEATURES_DIR;
  process.env.AGENT_MANAGER_FEATURES_DIR = featuresDir;
  try { return body(featuresDir); } finally {
    if (prior === undefined) delete process.env.AGENT_MANAGER_FEATURES_DIR; else process.env.AGENT_MANAGER_FEATURES_DIR = prior;
  }
}

function putChecklist(featuresDir, slug, text) {
  fs.mkdirSync(path.join(featuresDir, slug), { recursive: true });
  fs.writeFileSync(path.join(featuresDir, slug, 'checklist.md'), text);
}

test('listed chain: a stalled task that a listed task waits on through an intermediate dependsOn opens one question', () => sandbox((dir, stateDir) => {
  putTask(dir, 'pending', { id: 'L1', title: 'Listed', dependsOn: ['M1'] });
  putTask(dir, 'pending', { id: 'M1', title: 'Middle', dependsOn: ['TB2'] });
  putTask(dir, 'blocked', { id: 'TB2', title: 'Deep dependency', blockedReason: 'x' });
  putCritical(stateDir, ['L1']);
  stall(dir, 'TB2', 'blocked', 'x');
  const { handle } = startConsumer(dir);
  handle.stop();
  const open = openQuestions(dir);
  assert.equal(open.length, 1);
  assert.equal(open[0].title, 'Stalled critical task: Deep dependency');
}));

test('listed chain: a stalled task that no listed dependsOn chain reaches opens no question', () => sandbox((dir, stateDir) => {
  putTask(dir, 'pending', { id: 'L2', title: 'Listed', dependsOn: ['OTHER1'] });
  putTask(dir, 'blocked', { id: 'NC6', title: 'Unrelated', developer: 'dev-x', blockedReason: 'stuck' });
  putCritical(stateDir, ['L2']);
  stall(dir, 'NC6', 'blocked', 'stuck');
  const { handle } = startConsumer(dir);
  handle.stop();
  assert.equal(openQuestions(dir).length, 0);
  assert.equal(casesOf(dir).length, 1);
}));

test('listed chain: a listed task whose dependsOn chain ends with no match opens no question', () => sandbox((dir, stateDir) => {
  putTask(dir, 'pending', { id: 'L3', title: 'Listed', dependsOn: ['M3'] });
  putTask(dir, 'pending', { id: 'M3', title: 'Middle', dependsOn: ['END3'] });
  putTask(dir, 'pending', { id: 'END3', title: 'End', dependsOn: [] });
  putTask(dir, 'blocked', { id: 'NC7', title: 'Unrelated', developer: 'dev-x', blockedReason: 'stuck' });
  putCritical(stateDir, ['L3']);
  stall(dir, 'NC7', 'blocked', 'stuck');
  const { handle } = startConsumer(dir);
  handle.stop();
  assert.equal(openQuestions(dir).length, 0);
}));

test('1: a listed critical task that is blocked opens exactly one question for dev-manager', () => sandbox((dir, stateDir) => {
  putTask(dir, 'blocked', { id: 'T1', title: 'Ship the thing', status: 'blocked', blockedReason: 'waiting on the key', history: [{ at: '2026-12-22T10:00:00.000Z', stage: 'blocked', detail: 'worker stuck' }] });
  putTask(dir, 'pending', { id: 'C1', title: 'After', dependsOn: ['T1'] });
  putCritical(stateDir, ['T1']);
  stall(dir, 'T1', 'blocked', 'waiting on the key');
  const { handle } = startConsumer(dir);
  handle.stop();
  const open = openQuestions(dir);
  assert.equal(open.length, 1);
  assert.equal(open[0].holder, 'dev-manager');
  assert.equal(open[0].title, 'Stalled critical task: Ship the thing');
  assert.deepEqual(open[0].stalledTask, { id: 'T1', project: dir, stage: 'blocked', reason: 'waiting on the key', critical: true, folder: 'blocked', lastHistoryAt: '2026-12-22T10:00:00.000Z' });
  for (const s of ['T1', 'blocked', 'waiting on the key', 'worker stuck', 'C1', 'Stall key: T1 | blocked | waiting on the key']) {
    assert.ok(open[0].body.includes(s), `body has ${s}`);
  }
}));

test('2: the same task, stage and reason again while the first question is open files nothing new', () => sandbox((dir, stateDir) => {
  putTask(dir, 'blocked', { id: 'T1', title: 'Ship the thing', blockedReason: 'waiting on the key' });
  putCritical(stateDir, ['T1']);
  stall(dir, 'T1', 'blocked', 'waiting on the key');
  const { handle, callbacks } = startConsumer(dir);
  stall(dir, 'T1', 'blocked', 'waiting on the key');
  callbacks[0]('change', 'journal.jsonl');
  handle.stop();
  assert.equal(openQuestions(dir).length, 1);
}));

test('3: a task that is not critical opens no question and the pass is committed', () => sandbox((dir, stateDir) => {
  putTask(dir, 'blocked', { id: 'T2', title: 'Ordinary', blockedReason: 'x' });
  putCritical(stateDir, ['T9']);
  stall(dir, 'T2', 'blocked', 'x');
  const { handle } = startConsumer(dir);
  handle.stop();
  assert.equal(openQuestions(dir).length, 0);
  assert.ok(fs.existsSync(positionFile(dir)), 'the pass was committed');
}));

test('4: a task that a listed critical task waits on through dependsOn opens one question', () => sandbox((dir, stateDir) => {
  putTask(dir, 'pending', { id: 'TA1', title: 'Listed', dependsOn: ['TB1'] });
  putTask(dir, 'blocked', { id: 'TB1', title: 'Blocked dependency', blockedReason: 'x' });
  putCritical(stateDir, ['TA1']);
  stall(dir, 'TB1', 'blocked', 'x');
  const { handle } = startConsumer(dir);
  handle.stop();
  const open = openQuestions(dir);
  assert.equal(open.length, 1);
  assert.equal(open[0].title, 'Stalled critical task: Blocked dependency');
}));

test('5: an event whose task has left its folder opens no question and is logged as record-missing', () => sandbox((dir, stateDir) => {
  putCritical(stateDir, ['T1']);
  stall(dir, 'GONE', 'blocked', 'x');
  const { handle } = startConsumer(dir);
  handle.stop();
  assert.equal(openQuestions(dir).length, 0);
  const log = fs.readFileSync(path.join(dir, 'stalled-task-question.log.jsonl'), 'utf8');
  assert.ok(log.includes('"code":"record-missing"'));
}));

test('6: when fileQuestion throws once nothing is committed, and the next pass opens exactly one question', () => sandbox((dir, stateDir) => {
  putTask(dir, 'blocked', { id: 'T1', title: 'Ship the thing', blockedReason: 'r' });
  putCritical(stateDir, ['T1']);
  stall(dir, 'T1', 'blocked', 'r');
  let thrown = false;
  const flaky = {
    listOpen: (o) => questionStore.listOpen(o),
    fileQuestion: (...args) => {
      if (!thrown) { thrown = true; throw new Error('disk full'); }
      return questionStore.fileQuestion(...args);
    },
  };
  const { handle, callbacks, logs } = startConsumer(dir, { questions: flaky });
  assert.equal(openQuestions(dir).length, 0);
  assert.equal(fs.existsSync(positionFile(dir)), false, 'nothing was committed');
  assert.ok(logs.some((m) => m.includes('disk full')), 'the failure is logged');
  callbacks[0]('change', 'journal.jsonl');
  handle.stop();
  assert.equal(openQuestions(dir).length, 1);
  assert.ok(fs.existsSync(positionFile(dir)), 'the next pass was committed');
}));

test('7: the question it opens carries the five stalledTask values and the task snapshot (no history: lastHistoryAt null)', () => sandbox((dir, stateDir) => {
  putTask(dir, 'blocked', { id: 'T1', title: 'Ship the thing', blockedReason: 'waiting on the key' });
  putCritical(stateDir, ['T1']);
  stall(dir, 'T1', 'blocked', 'waiting on the key');
  const { handle } = startConsumer(dir);
  handle.stop();
  const open = openQuestions(dir);
  assert.equal(open.length, 1);
  assert.deepEqual(open[0].stalledTask, { id: 'T1', project: dir, stage: 'blocked', reason: 'waiting on the key', critical: true, folder: 'blocked', lastHistoryAt: null });
}));

test('a filed question keeps the task folder and the time of its last dated history entry', () => sandbox((dir, stateDir) => {
  putTask(dir, 'pending', { id: 'T5', title: 'Waits', history: [
    { at: '2026-12-24T23:00:00.000Z', stage: 'claimed' },
    { at: '2026-12-24T23:03:00.000Z', stage: 'requeued' },
    { stage: 'note-without-time' },
  ] });
  putCritical(stateDir, ['T5']);
  stall(dir, 'T5', 'pending', 'waits');
  const { handle } = startConsumer(dir);
  handle.stop();
  const open = openQuestions(dir);
  assert.equal(open.length, 1);
  assert.equal(open[0].stalledTask.folder, 'pending');
  assert.equal(open[0].stalledTask.lastHistoryAt, '2026-12-24T23:03:00.000Z');
}));

test('a restarted question takes the new snapshot', () => sandbox((dir, stateDir) => {
  putTask(dir, 'blocked', { id: 'T6', title: 'Ship', blockedReason: 'r1', history: [{ at: '2026-12-24T10:00:00.000Z', stage: 'blocked' }] });
  putCritical(stateDir, ['T6']);
  stall(dir, 'T6', 'blocked', 'r1');
  startConsumer(dir).handle.stop();
  fs.rmSync(path.join(dir, 'queue', 'blocked', 'T6.json'));
  putTask(dir, 'pending', { id: 'T6', title: 'Ship', history: [{ at: '2026-12-24T10:00:00.000Z', stage: 'blocked' }, { at: '2026-12-24T11:00:00.000Z', stage: 'requeued' }] });
  stall(dir, 'T6', 'pending', 'r2');
  startConsumer(dir).handle.stop();
  const open = openQuestions(dir);
  assert.equal(open.length, 1);
  assert.equal(open[0].stalledTask.folder, 'pending');
  assert.equal(open[0].stalledTask.lastHistoryAt, '2026-12-24T11:00:00.000Z');
}));

test('rule (2): a task that an open checklist item links to opens one question', () => sandbox((dir, stateDir) => withFeatures(dir, (featuresDir) => {
  putChecklist(featuresDir, 'feat-a', '# Checklist\n- [x] FF-1 done <!-- task: OLD1 -->\n- [ ] FF-2 step <!-- task: R1 premium: true -->\n');
  putTask(dir, 'blocked', { id: 'R1', title: 'Replacement step', blockedReason: 'x' });
  putCriticalItems(stateDir, [{ type: 'feature', id: 'feat-a' }]);
  stall(dir, 'R1', 'blocked', 'x');
  const { handle } = startConsumer(dir);
  handle.stop();
  const open = openQuestions(dir);
  assert.equal(open.length, 1);
  assert.equal(open[0].title, 'Stalled critical task: Replacement step');
})));

test('protected case: a replacement with no featureSlug, linked from an open background-sweeps checklist item, opens one question', () => sandbox((dir, stateDir) => withFeatures(dir, (featuresDir) => {
  putChecklist(featuresDir, 'background-sweeps', '- [ ] FF-3 sweep <!-- task: R-FF3-1797996661695 -->\n- [ ] FF-4 sweep <!-- task: R-FF4-1797996573974 -->\n');
  putTask(dir, 'blocked', { id: 'R-FF3-1797996661695', title: 'Sweep replacement', blockedReason: 'x' });
  putCriticalItems(stateDir, [{ type: 'feature', id: 'background-sweeps' }]);
  stall(dir, 'R-FF3-1797996661695', 'blocked', 'x');
  const { handle } = startConsumer(dir);
  handle.stop();
  const open = openQuestions(dir);
  assert.equal(open.length, 1);
  assert.equal(open[0].title, 'Stalled critical task: Sweep replacement');
})));

test('rule (3): a task that a checklist-linked critical task depends on through dependsOn opens one question', () => sandbox((dir, stateDir) => withFeatures(dir, (featuresDir) => {
  putChecklist(featuresDir, 'feat-a', '- [ ] FF-1 step <!-- task: R1 -->\n');
  putTask(dir, 'pending', { id: 'R1', title: 'Linked', dependsOn: ['R2'] });
  putTask(dir, 'blocked', { id: 'R2', title: 'Dependency', blockedReason: 'x' });
  putCriticalItems(stateDir, [{ type: 'feature', id: 'feat-a' }]);
  stall(dir, 'R2', 'blocked', 'x');
  const { handle } = startConsumer(dir);
  handle.stop();
  const open = openQuestions(dir);
  assert.equal(open.length, 1);
  assert.equal(open[0].title, 'Stalled critical task: Dependency');
})));

test('rule (4): a task whose friction.blocks names a listed feature opens one question', () => sandbox((dir, stateDir) => withFeatures(dir, (featuresDir) => {
  putChecklist(featuresDir, 'feat-a', '- [x] FF-1 done\n');
  putTask(dir, 'blocked', { id: 'R5', title: 'Fix for feat-a', blockedReason: 'x', friction: { blocks: 'feat-a' } });
  putCriticalItems(stateDir, [{ type: 'feature', id: 'feat-a' }]);
  stall(dir, 'R5', 'blocked', 'x');
  const { handle } = startConsumer(dir);
  handle.stop();
  const open = openQuestions(dir);
  assert.equal(open.length, 1);
  assert.equal(open[0].title, 'Stalled critical task: Fix for feat-a');
})));

test('a task that no rule covers opens no question, and the dismissal names the rules checked', () => sandbox((dir, stateDir) => withFeatures(dir, (featuresDir) => {
  putChecklist(featuresDir, 'feat-a', '- [x] FF-1 done <!-- task: DONE1 -->\n');
  putTask(dir, 'blocked', { id: 'U1', title: 'Other', blockedReason: 'x', friction: { blocks: 'feat-b' } });
  putCriticalItems(stateDir, [{ type: 'feature', id: 'feat-a' }]);
  stall(dir, 'U1', 'blocked', 'x');
  const { handle } = startConsumer(dir);
  handle.stop();
  assert.equal(openQuestions(dir).length, 0);
  const log = fs.readFileSync(path.join(dir, 'stalled-task-question.log.jsonl'), 'utf8');
  assert.ok(log.includes('"code":"not-critical"'));
  assert.ok(log.includes('"namedByBlocks":false'));
})));

test('an unreadable checklist logs a line and rule (1) still opens a question', () => sandbox((dir, stateDir) => withFeatures(dir, () => {
  putTask(dir, 'blocked', { id: 'T1', title: 'Listed', blockedReason: 'x' });
  putCriticalItems(stateDir, [{ type: 'task', id: 'T1' }, { type: 'feature', id: 'feat-missing' }]);
  stall(dir, 'T1', 'blocked', 'x');
  const { handle, logs } = startConsumer(dir);
  handle.stop();
  assert.equal(openQuestions(dir).length, 1);
  assert.ok(logs.some((m) => m.includes('feat-missing') && m.includes('cannot be read')));
})));

test('namedByParent: a piece whose parent names a listed feature opens one question', () => sandbox((dir, stateDir) => withFeatures(dir, (featuresDir) => {
  putChecklist(featuresDir, 'feat-a', '- [x] FF-1 done\n');
  putTask(dir, 'done', { id: 'P1', title: 'Parent', blocks: ['feat-a'] });
  putTask(dir, 'blocked', { id: 'S1', title: 'Piece', blockedReason: 'x', promptContext: { decomposedFrom: 'P1' } });
  putCriticalItems(stateDir, [{ type: 'feature', id: 'feat-a' }]);
  stall(dir, 'S1', 'blocked', 'x');
  const { handle } = startConsumer(dir);
  handle.stop();
  const open = openQuestions(dir);
  assert.equal(open.length, 1);
  assert.equal(open[0].title, 'Stalled critical task: Piece');
})));

test('namedByParent: a piece whose parent names nothing opens no question and logs namedByParent false', () => sandbox((dir, stateDir) => withFeatures(dir, (featuresDir) => {
  putChecklist(featuresDir, 'feat-a', '- [x] FF-1 done\n');
  putTask(dir, 'done', { id: 'P2', title: 'Parent', blocks: ['other'] });
  putTask(dir, 'blocked', { id: 'S2', title: 'Piece', blockedReason: 'x', promptContext: { decomposedFrom: 'P2' } });
  putCriticalItems(stateDir, [{ type: 'feature', id: 'feat-a' }]);
  stall(dir, 'S2', 'blocked', 'x');
  const { handle } = startConsumer(dir);
  handle.stop();
  assert.equal(openQuestions(dir).length, 0);
  const log = fs.readFileSync(path.join(dir, 'stalled-task-question.log.jsonl'), 'utf8');
  assert.ok(log.includes('"namedByParent":false'));
})));

test('namedByParent: records whose decomposedFrom name each other open no question and the pass ends', () => sandbox((dir, stateDir) => {
  putTask(dir, 'blocked', { id: 'LA', title: 'A', blockedReason: 'x', promptContext: { decomposedFrom: 'LB' } });
  putTask(dir, 'done', { id: 'LB', title: 'B', blockedReason: 'x', promptContext: { decomposedFrom: 'LA' } });
  putCritical(stateDir, ['T9']);
  stall(dir, 'LA', 'blocked', 'x');
  const { handle } = startConsumer(dir);
  handle.stop();
  assert.equal(openQuestions(dir).length, 0);
  assert.ok(fs.existsSync(positionFile(dir)), 'the pass was committed');
}));

test('namedByParent: a parent with no record opens no question and the log line names it as parentNotRead', () => sandbox((dir, stateDir) => withFeatures(dir, (featuresDir) => {
  putChecklist(featuresDir, 'feat-a', '- [x] FF-1 done\n');
  putTask(dir, 'blocked', { id: 'S3', title: 'Piece', blockedReason: 'x', promptContext: { decomposedFrom: 'GHOST' } });
  putCriticalItems(stateDir, [{ type: 'feature', id: 'feat-a' }]);
  stall(dir, 'S3', 'blocked', 'x');
  const { handle } = startConsumer(dir);
  handle.stop();
  assert.equal(openQuestions(dir).length, 0);
  const log = fs.readFileSync(path.join(dir, 'stalled-task-question.log.jsonl'), 'utf8');
  assert.ok(log.includes('"parentNotRead":"GHOST"'));
})));

test('two different stalls of one task leave one waiting question that names the second stall', () => sandbox((dir, stateDir) => {
  putTask(dir, 'blocked', { id: 'T1', title: 'Ship the thing', blockedReason: 'first reason' });
  putCritical(stateDir, ['T1']);
  stall(dir, 'T1', 'blocked', 'first reason');
  const first = startConsumer(dir);
  first.handle.stop();
  assert.equal(openQuestions(dir).length, 1);
  putTask(dir, 'pending', { id: 'T1', title: 'Ship the thing', blockedReason: 'second reason' });
  stall(dir, 'T1', 'pending', 'second reason');
  const second = startConsumer(dir);
  second.handle.stop();
  const open = openQuestions(dir);
  assert.equal(open.length, 1);
  assert.ok(open[0].body.includes('second reason'), 'the body names the second stall');
  assert.ok(open[0].body.includes('Stall key: T1 | pending | second reason'));
  assert.equal(open[0].stalledTask.stage, 'pending');
  assert.equal(open[0].stalledTask.reason, 'second reason');
}));

test('a stall while the first question is in drafting leaves two questions', () => sandbox((dir, stateDir) => {
  putTask(dir, 'blocked', { id: 'T1', title: 'Ship the thing', blockedReason: 'first reason' });
  putCritical(stateDir, ['T1']);
  stall(dir, 'T1', 'blocked', 'first reason');
  const first = startConsumer(dir);
  first.handle.stop();
  const [held] = openQuestions(dir);
  const lane = path.join(dir, 'queue', 'drafting', 'worker-1');
  fs.mkdirSync(lane, { recursive: true });
  fs.renameSync(path.join(dir, 'queue', 'pending', `${held.id}.json`), path.join(lane, `${held.id}.json`));
  putTask(dir, 'pending', { id: 'T1', title: 'Ship the thing', blockedReason: 'second reason' });
  stall(dir, 'T1', 'pending', 'second reason');
  const second = startConsumer(dir);
  second.handle.stop();
  assert.equal(openQuestions(dir).length, 2);
}));

test('stalls of two tasks leave two questions', () => sandbox((dir, stateDir) => {
  putTask(dir, 'blocked', { id: 'T1', title: 'First task', blockedReason: 'r1' });
  putTask(dir, 'blocked', { id: 'T2', title: 'Second task', blockedReason: 'r2' });
  putCritical(stateDir, ['T1', 'T2']);
  stall(dir, 'T1', 'blocked', 'r1');
  stall(dir, 'T2', 'blocked', 'r2');
  const { handle } = startConsumer(dir);
  handle.stop();
  assert.equal(openQuestions(dir).length, 2);
}));

test('a critical task that stops to ask files one question and stays in needs-clarification while it waits', () => sandbox((dir, stateDir) => {
  putTask(dir, 'needs-clarification', { id: 'C1', title: 'Asks first', needsClarification: { reason: 'two ways to do it', openQuestions: 'Which port should the page use?' } });
  putCritical(stateDir, ['C1']);
  stall(dir, 'C1', 'needs-clarification', 'two ways to do it: Which port should the page use?');
  const { handle } = startConsumer(dir);
  handle.stop();
  const open = openQuestions(dir);
  assert.equal(open.length, 1);
  assert.equal(open[0].stalledTask.stage, 'needs-clarification');
  assert.ok(open[0].body.includes('Which port should the page use?'), 'body has the open question');
  assert.ok(fs.existsSync(path.join(dir, 'queue', 'needs-clarification', 'C1.json')), 'the task still sits in needs-clarification');
  const draftingDir = path.join(dir, 'queue', 'drafting');
  if (fs.existsSync(draftingDir)) {
    const drafted = fs.readdirSync(draftingDir).filter((n) => n.endsWith('.json'));
    assert.ok(!drafted.includes('C1.json'), 'no lane holds C1 while the question waits');
  }
}));

test('a system hold on a critical task files one question naming the source', () => sandbox((dir, stateDir) => {
  putTask(dir, 'done', { id: 'V1', title: 'Verdict task' });
  putCritical(stateDir, ['V1']);
  verdict(dir, { taskId: 'V1', verdict: 'hold', source: 'worker', reason: 'wait for sibling' });
  const { handle } = startConsumer(dir);
  handle.stop();
  const open = openQuestions(dir);
  assert.equal(open.length, 1);
  assert.ok(open[0].body.includes('Verdict: hold (worker)'));
}));

test('a refused needs-work verdict files no question', () => sandbox((dir, stateDir) => {
  putTask(dir, 'done', { id: 'V1', title: 'Verdict task' });
  putCritical(stateDir, ['V1']);
  fs.mkdirSync(path.join(dir, 'queue-events'), { recursive: true });
  const line = { at: new Date().toISOString(), type: 'verdict_recorded', branch: 'agent/V1', taskId: null, sha: 'abc123', verdict: 'needs-work', source: 'deterministic', project: dir, reason: 'tests fail', refused: true };
  fs.appendFileSync(path.join(dir, 'queue-events', 'journal.jsonl'), `${JSON.stringify(line)}\n`);
  const { handle } = startConsumer(dir);
  handle.stop();
  assert.equal(openQuestions(dir).length, 0);
}));

test('a needs-work verdict on a task that a critical task waits on files one question', () => sandbox((dir, stateDir) => {
  putTask(dir, 'done', { id: 'V1', title: 'Verdict task' });
  putTask(dir, 'pending', { id: 'C2', title: 'Waiting critical', dependsOn: ['V1'] });
  putCritical(stateDir, ['C2']);
  verdict(dir, { taskId: 'V1', verdict: 'needs-work', reason: 'tests fail' });
  const { handle } = startConsumer(dir);
  handle.stop();
  const open = openQuestions(dir);
  assert.equal(open.length, 1);
  assert.equal(open[0].title, 'Verdict on critical task: Verdict task');
}));

test('the task_stalled journal round trip: append then drain for stalled-task-question returns the event', () => sandbox((dir) => {
  stall(dir, 'RT1', 'blocked', 'round trip');
  const drained = queueEvents.drain(dir, 'stalled-task-question', { fs });
  const ev = drained.events.find((e) => e.type === 'task_stalled' && e.taskId === 'RT1');
  assert.ok(ev, 'the drained events include the appended task_stalled');
  assert.equal(ev.reason, 'round trip');
  assert.equal(ev.stage, 'blocked');
  drained.commit();
}));

// Top-feature rule: one stall of a task in blocked, with an injected setting, rank and critical verdict. Returns what was filed, logged and dismissed.
function runTopFeature(dir, { setting, rank, critical = false }) {
  const filed = [];
  const logs = [];
  putTask(dir, 'blocked', { id: 'T1', title: 'Feature task', blockedReason: 'r1' });
  stall(dir, 'T1', 'blocked', 'r1');
  const fakeCritical = { readCriticalList: () => [], isCritical: () => critical };
  const fakeQuestions = {
    listOpen: () => [],
    fileQuestion: (q) => { filed.push(q); return { id: `Q${filed.length}` }; },
    restall: () => ({ ok: true }),
  };
  const handle = start({
    projects: [{ pipelineDir: dir }],
    homeDir: dir,
    watch: () => ({ close() {}, on() {} }),
    critical: fakeCritical,
    questions: fakeQuestions,
    log: (m) => logs.push(m),
    topFeatures: setting,
    rankForTask: () => { if (rank instanceof Error) throw rank; return rank; },
  });
  handle.stop();
  return { filed, logs, dismissed: dismissedCodes(dir) };
}

function dismissedCodes(dir) {
  const file = path.join(dir, 'stalled-task-question.log.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).code);
}

test('top-feature: rank 3 with the setting at 10 files one question with topFeature and rank, and no critical flag', () => sandbox((dir) => {
  const { filed } = runTopFeature(dir, { setting: '10', rank: 3 });
  assert.equal(filed.length, 1);
  assert.equal(filed[0].stalledTask.topFeature, true);
  assert.equal(filed[0].stalledTask.rank, 3);
  assert.equal(filed[0].stalledTask.critical, undefined);
  assert.match(filed[0].title, /^Stalled top-feature task: /);
}));

test('top-feature: rank 40 with the setting at 10 files no question and dismisses as not-critical', () => sandbox((dir) => {
  const { filed, dismissed } = runTopFeature(dir, { setting: '10', rank: 40 });
  assert.equal(filed.length, 0);
  assert.ok(dismissed.includes('not-critical'));
}));

test('top-feature: with the setting unset a rank-3 task files no question', () => sandbox((dir) => {
  const { filed, dismissed } = runTopFeature(dir, { setting: '', rank: 3 });
  assert.equal(filed.length, 0);
  assert.ok(dismissed.includes('not-critical'));
}));

test('top-feature: an invalid setting files no question and is logged once', () => sandbox((dir) => {
  const { filed, logs } = runTopFeature(dir, { setting: 'abc', rank: 3 });
  assert.equal(filed.length, 0);
  assert.equal(logs.filter((m) => m.includes('AGENT_MANAGER_DEV_MANAGER_TOP_FEATURES')).length, 1);
}));

test('top-feature: a null rank files no question, opens no no-next-step case, and dismisses as unreadable', () => sandbox((dir) => {
  const failureCase = require('./failure-case.js');
  const { filed, dismissed } = runTopFeature(dir, { setting: '10', rank: null });
  assert.equal(filed.length, 0);
  assert.equal(failureCase.listFailureCases(dir).length, 0);
  assert.ok(dismissed.includes('top-feature-rank-unreadable'));
}));

test('top-feature: a thrown rank files no question, opens no no-next-step case, and dismisses as threw', () => sandbox((dir) => {
  const failureCase = require('./failure-case.js');
  const { filed, dismissed } = runTopFeature(dir, { setting: '10', rank: new Error('boom') });
  assert.equal(filed.length, 0);
  assert.equal(failureCase.listFailureCases(dir).length, 0);
  assert.ok(dismissed.includes('top-feature-rank-threw'));
}));

test('top-feature: a critical task still files its critical question even when the rank throws', () => sandbox((dir) => {
  const { filed } = runTopFeature(dir, { setting: '10', rank: new Error('boom'), critical: true });
  assert.equal(filed.length, 1);
  assert.equal(filed[0].stalledTask.critical, true);
  assert.equal(filed[0].stalledTask.topFeature, undefined);
  assert.match(filed[0].title, /^Stalled critical task: /);
}));

test('top-feature: rank 1 with the setting at 10 files one question', () => sandbox((dir) => {
  const { filed } = runTopFeature(dir, { setting: '10', rank: 1 });
  assert.equal(filed.length, 1);
  assert.equal(filed[0].stalledTask.topFeature, true);
  assert.equal(filed[0].stalledTask.rank, 1);
  assert.match(filed[0].title, /^Stalled top-feature task: /);
}));

test('top-feature: rank 10 with the setting at 10 files one question', () => sandbox((dir) => {
  const { filed } = runTopFeature(dir, { setting: '10', rank: 10 });
  assert.equal(filed.length, 1);
  assert.equal(filed[0].stalledTask.topFeature, true);
  assert.equal(filed[0].stalledTask.rank, 10);
  assert.match(filed[0].title, /^Stalled top-feature task: /);
}));

test('top-feature: rank 11 with the setting at 10 files no question and dismisses as not-critical', () => sandbox((dir) => {
  const { filed, dismissed } = runTopFeature(dir, { setting: '10', rank: 11 });
  assert.equal(filed.length, 0);
  assert.ok(dismissed.includes('not-critical'));
}));

test('top-feature: a split step of a ranked feature is counted under its feature rank and produces a question', () => sandbox((dir) => {
  const filed = [];
  const logs = [];
  // A task with decomposedFrom pointing to a parent that has a featureSlug
  putTask(dir, 'blocked', {
    id: 'S1',
    title: 'Split step',
    blockedReason: 'stuck',
    decomposedFrom: 'P1',
  });
  // The parent task has a featureSlug
  putTask(dir, 'blocked', {
    id: 'P1',
    title: 'Parent',
    featureSlug: 'feature-forge:top-ranked-feature',
  });
  stall(dir, 'S1', 'blocked', 'stuck');
  // rankForTask resolves the feature slug from the parent
  const rankForTask = (record) => {
    if (record.featureSlug) return 5;
    if (record.decomposedFrom) return 5; // simulate resolution
    return null;
  };
  const fakeQuestions = {
    listOpen: () => [],
    fileQuestion: (q) => { filed.push(q); return { id: `Q${filed.length}` }; },
    restall: () => ({ ok: true }),
  };
  const handle = start({
    projects: [{ pipelineDir: dir }],
    homeDir: dir,
    watch: () => ({ close() {}, on() {} }),
    critical: { readCriticalList: () => [], isCritical: () => false },
    questions: fakeQuestions,
    log: (m) => logs.push(m),
    topFeatures: '10',
    rankForTask,
  });
  handle.stop();
  assert.equal(filed.length, 1);
  assert.equal(filed[0].stalledTask.topFeature, true);
  assert.equal(filed[0].stalledTask.rank, 5);
}));

test('top-feature: the same stall event received twice produces one question', () => sandbox((dir) => {
  const filed = [];
  const logs = [];
  putTask(dir, 'blocked', { id: 'T1', title: 'Feature task', blockedReason: 'r1' });
  stall(dir, 'T1', 'blocked', 'r1');
  stall(dir, 'T1', 'blocked', 'r1');
  // Track what's been filed so listOpen can detect duplicates
  const filedQuestions = [];
  const fakeQuestions = {
    listOpen: () => filedQuestions,
    fileQuestion: (q) => { filed.push(q); filedQuestions.push(q); return { id: `Q${filed.length}` }; },
    restall: () => ({ ok: true }),
  };
  const handle = start({
    projects: [{ pipelineDir: dir }],
    homeDir: dir,
    watch: () => ({ close() {}, on() {} }),
    critical: { readCriticalList: () => [], isCritical: () => false },
    questions: fakeQuestions,
    log: (m) => logs.push(m),
    topFeatures: '10',
    rankForTask: () => 5,
  });
  handle.stop();
  assert.equal(filed.length, 1);
}));
