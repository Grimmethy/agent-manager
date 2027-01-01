'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { onBranchMerged } = require('../../wiki-index/on-merge.js');
const { tempDir, git, put, makeRepo, fakeWikilink, fakeChecker } = require('../../wiki-index/fixture.js');

const PACKAGE_ROOT = path.resolve(__dirname, '..', '..', '..');
const STEM = 'adhoc-post-op-failed-after-a-merge-';

// Fake client, as in src/post-op/__tests__/completion.test.js: answers every role with text, no model is reached.
function makeClient() {
  const calls = [];
  return {
    calls,
    async callOnce({ source }) {
      calls.push(source);
      return { response: `answer from ${source}` };
    },
  };
}

function world(t) {
  const dir = tempDir(t, 'hookwire');
  const origin = path.join(dir, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  const repo = makeRepo(path.join(dir, 'sample'), { 'a.js': 'a\n', 'docs/index/sample.md': '# m\n' });
  git(repo, 'config', 'user.name', 't');
  git(repo, 'config', 'user.email', 't@example.invalid');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', 'origin', 'main');
  git(repo, 'fetch', '-q', 'origin');
  // agent-manager's own pipeline folder: where post-op rows and friction tasks go.
  const pipeline = path.join(dir, 'pipeline');
  put(pipeline, { 'task-domains.json': '{"adhoc":{}}' });
  fs.mkdirSync(path.join(pipeline, 'queue', 'done'), { recursive: true });
  // The merged repo has a pipeline folder of its own.
  const other = path.join(dir, 'other');
  put(other, { 'task-domains.json': '{"adhoc":{}}' });
  fs.mkdirSync(path.join(other, 'queue', 'done'), { recursive: true });
  const projects = path.join(dir, 'projects.json');
  fs.writeFileSync(projects, JSON.stringify([
    { repoRoot: PACKAGE_ROOT, pipelineDir: pipeline, domainsPath: path.join(pipeline, 'task-domains.json') },
    { repoRoot: repo, pipelineDir: other, domainsPath: path.join(other, 'task-domains.json') },
  ]));
  // One feature whose checklist is fully ticked; the previous status is set per test.
  const features = path.join(dir, 'features');
  put(path.join(features, 'f1'), { 'checklist.md': '- [x] one\n- [x] two\n' });
  const state = path.join(dir, 'state');
  fs.mkdirSync(state, { recursive: true });
  const env = {
    WIKI_INDEX_STATE_DIR: state,
    AGENT_MANAGER_PIPELINE_DIR: pipeline,
    AGENT_MANAGER_PROJECTS_PATH: projects,
    FEATURE_FORGE_FEATURES_DIR: features,
    WIKILINK_BIN: fakeWikilink(dir),
    ...fakeChecker(dir),
  };
  const client = makeClient();
  const call = async () => ({ response: 'Does a thing.' });
  const options = { env, pipelineDir: pipeline, call, repos: [{ name: 'sample', repoRoot: repo }], postOpClient: client };
  return { dir, repo, pipeline, other, state, env, client, options };
}

// A slug seen for the first time is never announced: f1 must be stored as open before the merge.
function setPrevious(w, status) {
  fs.writeFileSync(path.join(w.state, 'feature-status-previous.json'), JSON.stringify({ f1: status }));
}

const postOpRows = (folder) => {
  try {
    return fs.readFileSync(path.join(folder, 'instances', 'post-op.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
};

const logRows = (w) => fs.readFileSync(path.join(w.state, 'on-merge.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

const frictionFiles = (w) => {
  try {
    return fs.readdirSync(path.join(w.pipeline, 'queue', 'adhoc')).filter((f) => f.startsWith(STEM));
  } catch { return []; }
};

// Removing queue/done makes postOpSources reject: the error case.
function breakSources(w) {
  fs.rmSync(path.join(w.pipeline, 'queue', 'done'), { recursive: true, force: true });
}

test('a completed feature runs the handler once and appends one row to the agent-manager folder', async (t) => {
  const w = world(t);
  setPrevious(w, 'open');
  const out = await onBranchMerged(w.repo, w.options);
  assert.equal(out.action, 'ran');
  const rows = postOpRows(w.pipeline);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].featureId, 'f1');
  // Two roles, one handler run: each role is asked once.
  assert.deepEqual(w.client.calls, ['dev-manager', 'ceo']);
});

test('the row goes to the agent-manager folder even when the merged repo has another pipeline folder', async (t) => {
  const w = world(t);
  setPrevious(w, 'open');
  await onBranchMerged(w.repo, w.options);
  assert.equal(postOpRows(w.pipeline).length, 1);
  assert.equal(postOpRows(w.other).length, 0);
});

test('a handler error is logged and onBranchMerged still gives its normal result', async (t) => {
  const w = world(t);
  setPrevious(w, 'open');
  breakSources(w);
  const out = await onBranchMerged(w.repo, w.options);
  assert.equal(out.action, 'ran');
  assert.equal(out.rows[0].clean, true);
  assert.equal(postOpRows(w.pipeline).length, 0);
  const failed = logRows(w).filter((r) => r.postOp);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].postOp.featureId, 'f1');
  assert.match(failed[0].postOp.error, /postOpSources/);
});

test('with WIKI_INDEX on, a failed handler files one friction task, and no second one while the first is open', async (t) => {
  const w = world(t);
  const env = { ...w.env, WIKI_INDEX: 'on' };
  const options = { ...w.options, env };
  breakSources(w);
  setPrevious(w, 'open');
  await onBranchMerged(w.repo, options);
  const files = frictionFiles(w);
  assert.equal(files.length, 1);
  const task = JSON.parse(fs.readFileSync(path.join(w.pipeline, 'queue', 'adhoc', files[0]), 'utf8'));
  assert.equal(task.kind, 'friction');
  assert.equal(task.premiumPriority, true);
  assert.match(task.promptContext.rawText, /f1/);
  // A second failure while the first task is open files nothing more.
  setPrevious(w, 'open');
  const second = await onBranchMerged(w.repo, options);
  assert.equal(second.action, 'ran');
  assert.equal(frictionFiles(w).length, 1);
});

test('in dry-run a failed handler files no friction task', async (t) => {
  const w = world(t);
  breakSources(w);
  setPrevious(w, 'open');
  const out = await onBranchMerged(w.repo, w.options);
  assert.equal(out.action, 'ran');
  assert.equal(frictionFiles(w).length, 0);
  const failed = logRows(w).filter((r) => r.postOp);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].postOp.error.length > 0, true);
});
