'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
// The derived_recheck lane: the source registration, its LANE_TASK_CLASSES gate, and the draft branch that hands a finding to handleRecheckTask.
// No test calls a model: every model call is a fake. AGENT_MANAGER_DERIVED_RECHECK_ACTS is never set. Run: node --test src/derived-recheck-lane.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'derived-recheck-lane-'));
process.env.AGENT_MANAGER_REPO_ROOT = tmp;
process.env.AGENT_MANAGER_PIPELINE_DIR = tmp;
process.env.AGENT_MANAGER_DOMAINS_PATH = path.join(tmp, 'task-domains.json');
fs.writeFileSync(process.env.AGENT_MANAGER_DOMAINS_PATH, '{}');
const savedClasses = process.env.LANE_TASK_CLASSES;
delete process.env.AGENT_MANAGER_DERIVED_RECHECK_ACTS;
require('./task-sources.js');
const { getRegisteredSource } = require('./task-source-registry.js');
const { draftTask } = require('./local-draft.js');
const { handleRecheckTask } = require('./derived-recheck-source.js');

test.afterEach(() => {
  if (savedClasses === undefined) delete process.env.LANE_TASK_CLASSES;
  else process.env.LANE_TASK_CLASSES = savedClasses;
});

// A temp git repo: one commit on branch master, with refs/remotes/origin/master pointing at it. Its src/alpha.js is the file the finding cites.
function makeRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'derived-recheck-repo-'));
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q', '-b', 'master');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  fs.mkdirSync(path.join(repo, 'src'));
  fs.writeFileSync(path.join(repo, 'src', 'alpha.js'), 'const a = 1; // bug here\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  git('update-ref', 'refs/remotes/origin/master', git('rev-parse', 'HEAD').trim());
  return repo;
}

function seedDraftFinding(name) {
  const queue = path.join(tmp, 'queue');
  fs.mkdirSync(path.join(queue, 'derived'), { recursive: true });
  const file = path.join(queue, 'derived', `${name}.json`);
  fs.writeFileSync(file, JSON.stringify({ id: name, source: 'derived_task', title: 'fix src/alpha.js:1 the bug', promptContext: { rawText: 'fix src/alpha.js:1 the bug' } }));
  const task = { id: `derived-recheck-${name}`, domain: 'derived_recheck', source: 'derived_recheck', title: 'fix src/alpha.js:1 the bug', status: 'drafting', history: [], promptContext: { findingId: name, findingFile: file } };
  return { file, task };
}

test('requiring task-sources registers derived_recheck with listedLanesOnly', () => {
  const src = getRegisteredSource('derived_recheck');
  assert.ok(src, 'derived_recheck is registered');
  assert.equal(src.listedLanesOnly, true);
  assert.equal(typeof src.next, 'function');
});

test('next returns null when LANE_TASK_CLASSES is unset, empty, or lacks derived_recheck, and reads the variable on each call', () => {
  const src = getRegisteredSource('derived_recheck');
  delete process.env.LANE_TASK_CLASSES;
  assert.equal(src.next(), null);
  process.env.LANE_TASK_CLASSES = '';
  assert.equal(src.next(), null);
  process.env.LANE_TASK_CLASSES = 'brain_dump_sort,adhoc';
  assert.equal(src.next(), null);
});

test('next never returns a promise, even on a listed lane', () => {
  const src = getRegisteredSource('derived_recheck');
  process.env.LANE_TASK_CLASSES = 'derived_recheck';
  const out = src.next();
  assert.ok(out === null || (typeof out === 'object' && typeof out.then !== 'function'));
});

test('draftTask on a finding citing src/alpha.js on origin/master: a good answer ends recorded, the verdict is in the history, one model call, no branch', async () => {
  const repo = makeRepo();
  process.env.AGENT_MANAGER_REPO_ROOT = repo;
  try {
    const { file, task } = seedDraftFinding('F-draft-ok');
    let calls = 0;
    const fakeCall = async () => { calls += 1; return 'VERDICT: STILL_TRUE\nPROOF: const a = 1; // bug here'; };
    const res = await draftTask(task, { localCall: fakeCall });
    assert.equal(res.succeeded, true);
    assert.equal(res.recorded, true);
    assert.equal(task.terminalDisposition, 'recorded');
    assert.equal(task.status, 'recorded');
    assert.ok(task.history.some((h) => h.stage === 'derived-recheck'), 'the verdict is in the history');
    assert.equal(calls, 1, 'exactly one model call');
    assert.equal(task.branch, undefined, 'no branch is recorded on the task');
    const branches = execFileSync('git', ['-C', repo, 'branch', '--format=%(refname:short)'], { encoding: 'utf8' }).trim().split('\n');
    assert.deepEqual(branches, ['master'], 'no branch is made in the repo');
    assert.equal(fs.existsSync(file), true, 'the finding stays in derived/ with acts off');
  } finally {
    process.env.AGENT_MANAGER_REPO_ROOT = tmp;
  }
});

test('draftTask with a localCall that throws: the record is blocked with the reason and the finding stays in derived/', async () => {
  const repo = makeRepo();
  process.env.AGENT_MANAGER_REPO_ROOT = repo;
  try {
    const { file, task } = seedDraftFinding('F-draft-throw');
    const throwingCall = async () => { throw new Error('ollama down'); };
    const res = await draftTask(task, { localCall: throwingCall });
    assert.equal(res.succeeded, true);
    assert.equal(res.blocked, true);
    assert.ok(res.blockedReason && res.blockedReason.length > 0, 'the reason is recorded');
    assert.equal(fs.existsSync(file), true, 'the finding stays in derived/');
  } finally {
    process.env.AGENT_MANAGER_REPO_ROOT = tmp;
  }
});

const readAlpha = (f) => { if (f === 'src/alpha.js') return 'const a = 1; // bug here'; throw new Error('missing'); };

function seedFinding(name) {
  const q = fs.mkdtempSync(path.join(tmp, 'q-'));
  fs.mkdirSync(path.join(q, 'derived'), { recursive: true });
  const file = path.join(q, 'derived', `${name}.json`);
  fs.writeFileSync(file, JSON.stringify({ id: name, source: 'derived_task', title: 'fix src/alpha.js:1 the bug', promptContext: { rawText: 'fix src/alpha.js:1 the bug' } }));
  const task = { id: `derived-recheck-${name}`, domain: 'derived_recheck', source: 'derived_recheck', title: 'fix src/alpha.js:1 the bug', promptContext: { findingId: name, findingFile: file } };
  return { q, file, task };
}

test('a fake ask verdict is handled: outcome ok, verdict logged, finding left in derived/ with acts off', async () => {
  const { q, file, task } = seedFinding('F-ok-1');
  const out = await handleRecheckTask(task, { queueDir: q, readFile: readAlpha, ask: async () => 'VERDICT: STILL_TRUE\nPROOF: const a = 1; // bug here', log: () => {}, env: {} });
  assert.equal(out.ok, true);
  assert.equal(out.verdict, 'STILL_TRUE');
  assert.equal(fs.existsSync(file), true);
  const log = fs.readFileSync(path.join(path.dirname(q), 'derived-recheck.jsonl'), 'utf8');
  assert.ok(log.includes('"verdict":"STILL_TRUE"'));
});

test('a failing ask blocks the outcome with a reason and leaves the finding in derived/', async () => {
  const { q, file, task } = seedFinding('F-fail-1');
  const out = await handleRecheckTask(task, { queueDir: q, readFile: readAlpha, ask: async () => { throw new Error('ollama down'); }, log: () => {}, env: {} });
  assert.equal(out.ok, false);
  assert.ok(out.reason && out.reason.length > 0);
  assert.equal(fs.existsSync(file), true);
});

test('claim: a waiting derived_recheck task is taken only by a lane whose taskClasses names derived_recheck', () => {
  const { pickClaimableTasks } = require('./next-claimable-task.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'derived-recheck-claim-'));
  const pending = path.join(root, 'queue', 'pending');
  fs.mkdirSync(pending, { recursive: true });
  fs.writeFileSync(path.join(pending, 'rc-1.json'), JSON.stringify({ id: 'rc-1', domain: 'derived_recheck', source: 'derived_recheck', title: 't', promptContext: {} }));
  const lanes = [
    { id: 'worker-listed', taskClasses: ['derived_recheck'] },
    { id: 'worker-nolist' },
    { id: 'worker-cloud', cloud: true },
  ];
  const claimed = (id) => pickClaimableTasks(pending, id, { lanes });
  assert.deepEqual(claimed('worker-listed'), ['rc-1.json']);
  assert.deepEqual(claimed('worker-nolist'), []);
  assert.deepEqual(claimed('worker-cloud'), []);
  assert.deepEqual(claimed('worker-unknown'), []);
});
