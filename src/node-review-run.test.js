'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { runNodeReview } = require('./node-review-run.js');

// No test calls a real model: every review is a fake passed in as opts.review.
const GIT_ID = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid'];
const RAW = 'diff --git a/a.txt b/a.txt\n+later\n';
const ON = { AGENT_MANAGER_NODE_REVIEWS: 'shadow' };

function git(repo, ...args) {
  return execFileSync('git', ['-C', repo, ...GIT_ID, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

// A repo with two commits: the base (a.txt 'base') and a later one (a.txt 'later'). The checkout is left on the later commit.
function makeRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'node-review-repo-'));
  git(repo, 'init', '-q');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'base\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'base');
  const base = git(repo, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'later\n');
  git(repo, 'commit', '-q', '-am', 'later');
  return { repo, base };
}

function makePipeline(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-review-pipe-'));
  fs.mkdirSync(path.join(dir, 'queue', 'node-review'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'queue', 'node-outbox'), { recursive: true });
  const name = 'HUB9-01-x.json';
  const file = path.join(dir, 'queue', 'node-review', name);
  if (content !== undefined) fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  return { dir, file, name, outboxFile: path.join(dir, 'queue', 'node-outbox', name) };
}

function recordFor(repo, base, extra = {}) {
  return { id: 'HUB9-01-x', title: 'T', rawDiff: RAW, implementResponse: 'did it', localVotes: [1], baseSha: base, nodeRepoPath: repo, ...extra };
}

// A fake review: records each call (the copy path, the repo root it was given, and what that root's a.txt holds) and returns result.
function fake(result) {
  const calls = [];
  const review = async (copyPath, env) => {
    const root = env.AGENT_MANAGER_REPO_ROOT;
    calls.push({ copyPath, root, a: fs.readFileSync(path.join(root, 'a.txt'), 'utf8') });
    return result;
  };
  return { review, calls };
}

test('with the switch unset, empty or off nothing is read, reviewed or changed', async () => {
  const { repo, base } = makeRepo();
  for (const env of [{}, { AGENT_MANAGER_NODE_REVIEWS: '' }, { AGENT_MANAGER_NODE_REVIEWS: 'off' }]) {
    const p = makePipeline(recordFor(repo, base));
    const before = fs.readFileSync(p.file);
    const f = fake({ succeeded: true, verdict: 'approved' });
    const logs = [];
    const r = await runNodeReview({ pipelineDir: p.dir, env, review: f.review, log: (m) => logs.push(m) });
    assert.equal(r.ran, false);
    assert.equal(f.calls.length, 0);
    assert.equal(logs.length, 0);
    assert.deepEqual(fs.readFileSync(p.file), before);
    assert.deepEqual(fs.readdirSync(path.join(p.dir, 'queue', 'node-outbox')), []);
  }
});

test('a review that does not succeed leaves the record byte-identical, with no nodeReview and one log line', async () => {
  const { repo, base } = makeRepo();
  const p = makePipeline(recordFor(repo, base));
  const before = fs.readFileSync(p.file);
  const f = fake({ succeeded: false, reason: 'model unreachable' });
  const logs = [];
  const r = await runNodeReview({ pipelineDir: p.dir, env: ON, review: f.review, log: (m) => logs.push(m) });
  assert.equal(r.done, false);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(fs.readFileSync(p.file), before);
  assert.equal(JSON.parse(fs.readFileSync(p.file, 'utf8')).nodeReview, undefined);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /model unreachable/);
  assert.match(logs[0], /stays in node-review/);
  assert.deepEqual(fs.readdirSync(p.dir + '/queue/node-outbox'), []);
});

test('a record with no baseSha, or one that is not a commit in its repo, is left alone and the review is never called', async () => {
  const { repo } = makeRepo();
  const cases = [{ baseSha: undefined }, { baseSha: '1234567890abcdef1234567890abcdef12345678' }];
  for (const extra of cases) {
    const p = makePipeline(recordFor(repo, 'unused', extra));
    const before = fs.readFileSync(p.file);
    const f = fake({ succeeded: true, verdict: 'approved' });
    const logs = [];
    await runNodeReview({ pipelineDir: p.dir, env: ON, review: f.review, log: (m) => logs.push(m) });
    assert.equal(f.calls.length, 0);
    assert.deepEqual(fs.readFileSync(p.file), before);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /stays in node-review/);
  }
});

test('an approved review saves nodeReview on the record and moves it to node-outbox', async () => {
  const { repo, base } = makeRepo();
  const p = makePipeline(recordFor(repo, base));
  const f = fake({ succeeded: true, verdict: 'approved' });
  const r = await runNodeReview({ pipelineDir: p.dir, env: ON, review: f.review, log: () => {} });
  assert.equal(r.done, true);
  assert.equal(fs.existsSync(p.file), false);
  const out = JSON.parse(fs.readFileSync(p.outboxFile, 'utf8'));
  const nr = out.nodeReview;
  assert.equal(nr.taskId, 'HUB9-01-x');
  assert.equal(nr.diffSha, crypto.createHash('sha256').update(RAW).digest('hex'));
  assert.equal(nr.claims.verdict, 'approved');
  assert.equal(nr.claims.baseSha, base);
  assert.deepEqual(nr.claims.votes, [1]);
  assert.deepEqual(nr.derivedFacts, {});
  assert.equal(out.rawDiff, RAW);
  assert.deepEqual(fs.readdirSync(path.join(p.dir, 'queue', 'node-review')), []);
});

test('needs-work and blocked both save claims.verdict rejected', async () => {
  const { repo, base } = makeRepo();
  for (const verdict of ['needs-work', 'blocked']) {
    const p = makePipeline(recordFor(repo, base));
    const f = fake({ succeeded: true, verdict });
    await runNodeReview({ pipelineDir: p.dir, env: ON, review: f.review, log: () => {} });
    const out = JSON.parse(fs.readFileSync(p.outboxFile, 'utf8'));
    assert.equal(out.nodeReview.claims.verdict, 'rejected', verdict);
  }
});

test('the reviewer gets a copy of the record and a snapshot of the base as its repo root, never the node checkout', async () => {
  const { repo, base } = makeRepo();
  const p = makePipeline(recordFor(repo, base));
  const f = fake({ succeeded: true, verdict: 'approved' });
  await runNodeReview({ pipelineDir: p.dir, env: ON, review: f.review, log: () => {} });
  assert.equal(f.calls.length, 1);
  const [c] = f.calls;
  assert.notEqual(c.root, repo);
  assert.equal(c.a, 'base\n');
  assert.equal(path.basename(c.copyPath), 'HUB9-01-x.json');
  assert.notEqual(path.dirname(c.copyPath), path.join(p.dir, 'queue', 'node-review'));
  assert.equal(fs.existsSync(c.root), false);
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'later\n');
  assert.equal(git(repo, 'rev-parse', 'HEAD') !== base, true);
});
