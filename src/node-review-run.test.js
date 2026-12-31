'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// src/node-review-run.js on real temporary git repositories and queue folders. No test calls a model: the review is a fake passed in, or a small script.
// Records have the shape a node's record really has: the draft's fields come from setDraftDiff / firstBuild (src/first-build.js), nodeRepoPath from the claim.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { execFileSync } = require('node:child_process');
const { runNodeReview, defaultReview, reviewLimitMs, baseSnapshot, cloudReviewerAlive } = require('./node-review-run.js');
const { setDraftDiff } = require('./first-build.js');
const { prepareAdhocWorktree } = require('./agentic-draft-common.js');
const { resolveGroundingRef } = require('./stacked-grounding.js');
const { detectDefaultBranch } = require('./git-runner.js');

const RAW = 'diff --git a/a.txt b/a.txt\n+later\n';
const ON = { AGENT_MANAGER_NODE_REVIEWS: 'shadow' };
const HUB = 'agent/hub-1';
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const temp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), name));

function git(repo, ...args) {
  return execFileSync('git', ['-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function commit(repo, files, message) {
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(repo, name), text);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', message);
  return git(repo, 'rev-parse', 'HEAD');
}

// The primary repo and a node checkout of it. The draft was made on `base`; the node's local master is one commit behind it and its origin/master one ahead.
function makeRepos() {
  const up = temp('node-review-up-');
  git(up, 'init', '-q', '-b', 'master');
  const old = commit(up, { 'a.txt': 'old\n', 'package.json': '{"name":"x"}', '.gitignore': 'node_modules/\n.venv/\n' }, 'old');
  const node = path.join(temp('node-review-node-'), 'checkout');
  execFileSync('git', ['clone', '-q', up, node], { stdio: 'ignore' });
  const base = commit(up, { 'a.txt': 'base\n' }, 'base');
  git(up, 'checkout', '-q', '-b', HUB);
  const hub = commit(up, { 'hub.txt': 'hub\n' }, 'hub');
  git(up, 'checkout', '-q', 'master');
  const later = commit(up, { 'a.txt': 'later\n' }, 'later');
  git(node, 'fetch', '-q', 'origin');
  return { up, node, old, base, hub, later };
}

function drafted(repo, base, extra = {}) {
  const task = { id: 'HUB9-01-x', title: 'T', implementResponse: 'did it', nodeRepoPath: repo, _draftBaseSha: base };
  setDraftDiff(task, RAW);
  delete task._draftBaseSha;
  return { ...task, ...extra };
}

function makePipeline() {
  const dir = temp('node-review-pipe-');
  const at = (...p) => path.join(dir, 'queue', ...p);
  fs.mkdirSync(at('node-review'), { recursive: true });
  fs.mkdirSync(at('node-outbox'));
  const put = (name, record, ageS = 0) => {
    fs.writeFileSync(at('node-review', name), typeof record === 'string' ? record : JSON.stringify(record));
    const t = Date.now() / 1000 - ageS;
    fs.utimesSync(at('node-review', name), t, t);
    return fs.readFileSync(at('node-review', name));
  };
  const names = (box) => fs.readdirSync(at(box)).sort();
  const out = (name) => JSON.parse(fs.readFileSync(at('node-outbox', name), 'utf8'));
  return { dir, at, put, names, out };
}

// A fake review: writes `writes` into the copy as review-task.js does, keeps what it was given, and answers `result`.
function fake(result, writes = {}) {
  const calls = [];
  const review = async (copyPath, env) => {
    const copy = JSON.parse(fs.readFileSync(copyPath, 'utf8'));
    calls.push({ id: copy.id, copy, env, a: fs.readFileSync(path.join(env.AGENT_MANAGER_REPO_ROOT, 'a.txt'), 'utf8') });
    fs.writeFileSync(copyPath, JSON.stringify({ ...copy, ...writes, title: 'changed by the review' }));
    return result;
  };
  return { review, calls };
}
const APPROVED = { succeeded: true, verdict: 'approved' };
async function run(p, f, extra = {}) {
  const logs = [];
  const result = await runNodeReview({ pipelineDir: p.dir, env: ON, review: f.review, log: (m) => logs.push(m), ...extra });
  return { result, logs };
}

test('with any other switch value nothing is reviewed or applied, and the waiting records go to node-outbox without a review', async () => {
  const { node, base } = makeRepos();
  for (const value of [undefined, '', 'off', 'yes', 'ON']) {
    const p = makePipeline();
    const before = p.put('a.json', drafted(node, base));
    const f = fake(APPROVED);
    const { result, logs } = await run(p, f, { env: { AGENT_MANAGER_NODE_REVIEWS: value } });
    assert.equal(result.ran, true, String(value));
    assert.equal(f.calls.length, 0, String(value));
    assert.equal(logs.length, 1, String(value));
    assert.deepEqual(p.names('node-review'), ['a.json']);
    assert.deepEqual(fs.readFileSync(p.at('node-review', 'a.json')), before, String(value));
    assert.deepEqual(p.names('node-outbox'), []);
  }
  for (const value of ['shadow', 'on']) {
    const p = makePipeline();
    p.put('a.json', drafted(node, base));
    await run(p, fake(APPROVED), { env: { AGENT_MANAGER_NODE_REVIEWS: value } });
    assert.equal(p.out('a.json').nodeReview.claims.verdict, 'approved', value);
  }
});

test('a successful review saves its own votes, model, reasons, verification, code and base on the original record and moves it', async () => {
  const { node, base } = makeRepos();
  const p = makePipeline();
  const record = drafted(node, base);
  p.put('a.json', record);
  const votes = [{ verdict: 'REJECT', model: 'haiku' }, { verdict: 'REJECT', model: 'haiku' }];
  const verification = { status: 'passed' };
  const { logs } = await run(p, fake({ succeeded: true, verdict: 'blocked', blockedReason: 'no test' }, { localVotes: votes, executedVerification: verification }));
  const { nodeReview, ...rest } = p.out('a.json');
  assert.deepEqual(rest, record);
  assert.deepEqual(nodeReview, {
    taskId: record.id, diffSha: sha256(RAW), derivedFacts: {},
    claims: { verdict: 'rejected', votes, reasons: 'no test', model: 'haiku', codeSha: nodeReview.claims.codeSha, baseSha: base, verification },
  });
  assert.deepEqual(p.names('node-review'), []);
  assert.equal(logs.length, 1);
});

test('claims.codeSha is the commit of the agent-manager checkout that ran the review', async () => {
  const { node, base, up } = makeRepos();
  const p = makePipeline();
  p.put('a.json', drafted(node, base));
  await run(p, fake(APPROVED), { agentRepo: up });
  assert.equal(p.out('a.json').nodeReview.claims.codeSha, git(up, 'rev-parse', 'HEAD'));
});

test('what an earlier review left on the record is not on the copy and not in the claims', async () => {
  const { node, base } = makeRepos();
  const p = makePipeline();
  p.put('a.json', drafted(node, base, {
    localVotes: [{ verdict: 'APPROVE', model: 'old' }], executedVerification: { status: 'passed' }, blockedReason: 'old', blockedStage: 'review',
    reviewProvider: 'deterministic-x', nodeReview: { claims: { verdict: 'approved' } }, abCallId: 'call-1',
  }));
  const f = fake({ succeeded: true, verdict: 'needs-work' });
  await run(p, f);
  for (const key of ['localVotes', 'executedVerification', 'blockedReason', 'blockedStage', 'reviewProvider', 'nodeReview']) assert.equal(key in f.calls[0].copy, false, key);
  const { claims } = p.out('a.json').nodeReview;
  assert.deepEqual([claims.verdict, claims.votes, claims.reasons, claims.model, claims.verification], ['rejected', [], null, null, null]);
});

test('the copy has no abCallId, so the draft\'s model statistics are not marked; the original keeps it', async () => {
  const { node, base } = makeRepos();
  const p = makePipeline();
  p.put('a.json', drafted(node, base, { abCallId: 'call-1' }));
  const f = fake(APPROVED);
  await run(p, f);
  assert.equal('abCallId' in f.calls[0].copy, false);
  assert.equal(p.out('a.json').abCallId, 'call-1');
});

test('the review gets the lane environment with the pipeline folder it was called for, and the snapshot as both repo roots', async () => {
  const { node, base } = makeRepos();
  const p = makePipeline();
  p.put('a.json', drafted(node, base));
  const f = fake(APPROVED);
  await run(p, f, { env: { ...ON, OLLAMA_URL: 'http://127.0.0.1:9', AGENT_MANAGER_APPLY_REPO_ROOT: node } });
  const { env, a } = f.calls[0];
  assert.equal(a, 'base\n');
  assert.equal(env.OLLAMA_URL, 'http://127.0.0.1:9');
  assert.equal(env.AGENT_MANAGER_PIPELINE_DIR, p.dir);
  assert.equal(env.AGENT_MANAGER_APPLY_REPO_ROOT, env.AGENT_MANAGER_REPO_ROOT);
  assert.equal(fs.existsSync(env.TMPDIR), false);
  assert.equal(git(node, 'status', '--porcelain'), '');
});

test('the base is read from firstBuild only while the first build is still the diff on the record; without a proven base it is not reviewed', async () => {
  const { node, base } = makeRepos();
  const firstBuild = { built: true, attemptNo: 1, from: 'diff', baseSha: base, sourceSha256: sha256(RAW) };
  const cases = [
    [{ firstBuild }, true],
    [{ firstBuild: { ...firstBuild, sourceSha256: sha256('an earlier diff') } }, false],
    [{ firstBuild: undefined, orientBaseSha: base }, false],
    [{ draftBase: { sha: '1234567890abcdef1234567890abcdef12345678', diffSha256: sha256(RAW) } }, false],
  ];
  for (const [fields, reviewed] of cases) {
    const p = makePipeline();
    const before = p.put('a.json', drafted(node, base, { draftBase: undefined, ...fields }));
    const f = fake(APPROVED);
    const { logs } = await run(p, f);
    assert.equal(f.calls.length, reviewed ? 1 : 0, JSON.stringify(fields));
    assert.equal(logs.length, 1);
    if (!reviewed) {
      assert.deepEqual(fs.readFileSync(p.at('node-review', 'a.json')), before);
      assert.deepEqual(p.names('node-outbox'), []);
    }
  }
});

test('in the snapshot the review\'s worktree starts at the base after its own fetch, wherever the node checkout stands', () => {
  const { node, base, later } = makeRepos();
  const stand = { behind: () => {}, ahead: () => git(node, 'merge', '-q', '--ff-only', 'origin/master'), detached: () => { git(node, 'checkout', '-q', '--detach'); git(node, 'branch', '-D', 'master'); }, side: () => git(node, 'checkout', '-q', '-b', 'side') };
  for (const [name, move] of Object.entries(stand)) {
    move();
    const dir = temp('node-review-snap-');
    const snapshot = path.join(dir, 'snapshot');
    baseSnapshot(node, base, snapshot);
    assert.deepEqual(git(snapshot, 'for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes').split('\n'), ['refs/heads/master', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/master'], name);
    const branch = detectDefaultBranch(snapshot);
    assert.equal(branch, 'master', name);
    assert.equal(prepareAdhocWorktree(snapshot, branch, path.join(dir, 'w'), 'throwaway/x').ok, true, name);
    assert.equal(git(path.join(dir, 'w'), 'rev-parse', 'HEAD'), base, name);
    assert.equal(git(snapshot, 'rev-parse', 'origin/master'), base, name);
    assert.equal(git(snapshot, 'config', 'remote.origin.url'), snapshot, name);
  }
  assert.equal(git(node, 'rev-parse', 'origin/master'), later);
  assert.equal(git(node, 'branch', '--list', 'throwaway/*'), '');
});

test('the hub branch of a stacked draft is in the snapshot at the node checkout\'s commit; missing or moved on, the draft is not reviewed', async () => {
  const { node, base, hub } = makeRepos();
  const snapshot = path.join(temp('node-review-snap-'), 'snapshot');
  baseSnapshot(node, hub, snapshot, HUB);
  assert.equal(resolveGroundingRef({ stacked: { branch: HUB } }, snapshot), HUB);
  assert.equal(git(snapshot, 'rev-parse', `origin/${HUB}`), hub);
  for (const [branch, why] of [['agent/none', /not in the node checkout/], [HUB, /has moved since the draft/]]) {
    const p = makePipeline();
    p.put('a.json', drafted(node, base, { stacked: { branch } }));
    const f = fake(APPROVED);
    const { logs } = await run(p, f);
    assert.equal(f.calls.length, 0);
    assert.match(logs[0], why);
    assert.deepEqual(p.names('node-outbox'), []);
  }
});

test('the review\'s worktree gets private copies of the node checkout\'s node_modules and .venv, a nested package is linked, and the originals are untouched', () => {
  const { up, node } = makeRepos();
  fs.mkdirSync(path.join(up, 'web'));
  const base = commit(up, { 'web/package.json': '{}' }, 'web');
  git(node, 'fetch', '-q', 'origin');
  for (const d of ['node_modules/dep', 'web/node_modules/dep', '.venv/bin']) fs.mkdirSync(path.join(node, d), { recursive: true });
  fs.writeFileSync(path.join(node, 'node_modules/dep/index.js'), 'original');
  fs.writeFileSync(path.join(node, '.venv/bin/python'), 'original');
  const dir = temp('node-review-snap-');
  const snapshot = path.join(dir, 'snapshot');
  baseSnapshot(node, base, snapshot);
  prepareAdhocWorktree(snapshot, 'master', path.join(dir, 'w'), 'throwaway/x');
  assert.equal(fs.existsSync(path.join(snapshot, 'web/node_modules/dep')), true);
  for (const file of ['node_modules/dep/index.js', '.venv/bin/python']) {
    assert.equal(fs.readFileSync(path.join(dir, 'w', file), 'utf8'), 'original');
    fs.writeFileSync(path.join(dir, 'w', file), 'changed');
    assert.equal(fs.readFileSync(path.join(node, file), 'utf8'), 'original');
  }
  fs.rmSync(dir, { recursive: true });
  assert.equal(fs.existsSync(path.join(node, 'node_modules/dep/index.js')), true);
});

test('a review without a usable answer moves the unchanged record on without a nodeReview, with one log line', async () => {
  const { node, base } = makeRepos();
  const answers = [{ succeeded: false, reason: 'model unreachable' }, { succeeded: 'yes', verdict: 'approved' }, { succeeded: true }, { succeeded: true, verdict: 'maybe' }, null];
  for (const answer of answers) {
    const p = makePipeline();
    const before = p.put('a.json', drafted(node, base));
    const { logs } = await run(p, fake(answer));
    assert.deepEqual(p.names('node-review'), ['a.json']);
    assert.deepEqual(fs.readFileSync(p.at('node-review', 'a.json')), before, JSON.stringify(answer));
    assert.deepEqual(p.names('node-outbox'), []);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /stays in node-review/);
  }
});

test('a review that cannot run moves the record to node-outbox without nodeReview; the lane log names the task and the reason', async () => {
  const { node, base } = makeRepos();
  const cases = [
    [{ nodeRepoPath: undefined }, APPROVED, 'nodeRepoPath is missing'],
    [{ id: 'HUB9-02-no-review' }, { succeeded: false, reason: 'gateway at its plan limit' }, 'gateway at its plan limit'],
  ];
  for (const [fields, answer, reason] of cases) {
    const p = makePipeline();
    const before = p.put('a.json', drafted(node, base, fields));
    const { logs } = await run(p, fake(answer));
    assert.deepEqual(p.names('node-review'), ['a.json']);
    assert.deepEqual(fs.readFileSync(p.at('node-review', 'a.json')), before, reason);
    assert.deepEqual(p.names('node-outbox'), []);
    assert.equal(logs.length, 1, reason);
    assert.ok(logs[0].includes(reason), reason);
    assert.match(logs[0], /stays in node-review/, reason);
  }
});

test('a move to node-outbox that fails leaves the record in node-review; the lane log names its path and the error', async () => {
  const { node, base } = makeRepos();
  const p = makePipeline();
  const file = p.at('node-review', 'a.json');
  const before = p.put('a.json', drafted(node, base));
  fs.rmSync(p.at('node-outbox'), { recursive: true });
  fs.writeFileSync(p.at('node-outbox'), 'not a folder');
  const { logs } = await run(p, fake(APPROVED), { env: { AGENT_MANAGER_NODE_REVIEWS: 'off' } });
  assert.deepEqual(p.names('node-review'), ['a.json']);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(logs.length, 1);
  assert.ok(logs[0].includes(file));
  assert.match(logs[0], /stays in node-review/);
});

test('a nodeReview this node did not make never leaves with a record whose review failed', async () => {
  const { node, base } = makeRepos();
  const p = makePipeline();
  p.put('a.json', drafted(node, base, { nodeReview: { claims: { verdict: 'approved' } } }));
  await run(p, fake({ succeeded: false }));
  assert.deepEqual(p.names('node-outbox'), []);
  assert.equal('nodeReview' in JSON.parse(fs.readFileSync(p.at('node-review', 'a.json'), 'utf8')), true);
});

test('records are taken oldest first; those that cannot be reviewed go on and the next one is reviewed in the same run, one review a run', async () => {
  const { node, base } = makeRepos();
  const p = makePipeline();
  p.put('c.json', 'not json', 40);
  p.put('b.json', drafted(node, base, { id: 'no-base', draftBase: undefined }), 30);
  p.put('z.json', drafted(node, base, { id: 'older' }), 20);
  p.put('a.json', drafted(node, base, { id: 'newer' }), 10);
  const f = fake(APPROVED);
  await run(p, f);
  assert.deepEqual(f.calls.map((c) => c.id), ['older']);
  assert.deepEqual(p.names('node-outbox'), ['z.json']);
  assert.deepEqual(p.names('node-review'), ['a.json', 'b.json', 'c.json']);
  const failing = fake({ succeeded: false });
  p.put('y.json', drafted(node, base, { id: 'last' }));
  await run(p, failing);
  assert.deepEqual(failing.calls.map((c) => c.id), ['newer']);
  assert.deepEqual(p.names('node-review'), ['a.json', 'b.json', 'c.json', 'y.json']);
});

test('two runs at once review one record once; the claim of a dead process is taken over and no claim is left behind', async () => {
  const { node, base } = makeRepos();
  const p = makePipeline();
  p.put('a.json', drafted(node, base));
  const claims = path.join(p.dir, 'instances', 'node-review-claims');
  fs.mkdirSync(path.join(claims, 'a.json.d'), { recursive: true });
  fs.writeFileSync(path.join(claims, 'a.json.d', 'owner'), '2147483646 worker-cloud\n');
  let second;
  const other = fake(APPROVED);
  const first = fake(APPROVED);
  const review = async (...args) => { second = await run(p, other); return first.review(...args); };
  await run(p, { review });
  assert.deepEqual([first.calls.length, other.calls.length, second.result.settled.length], [1, 0, 0]);
  assert.deepEqual(p.names('node-outbox'), ['a.json']);
  assert.deepEqual(fs.readdirSync(claims), []);
});

test('a file already in node-outbox is never overwritten, before or during the review, and does not stop the next record', async () => {
  const { node, base } = makeRepos();
  const p = makePipeline();
  p.put('a.json', drafted(node, base), 20);
  p.put('b.json', drafted(node, base, { id: 'b' }), 10);
  fs.writeFileSync(p.at('node-outbox', 'a.json'), 'first');
  const f = fake(APPROVED);
  const review = (...args) => { fs.writeFileSync(p.at('node-outbox', 'b.json'), 'late'); return f.review(...args); };
  await run(p, { review });
  assert.deepEqual(f.calls.map((c) => c.id), ['b']);
  assert.equal(fs.readFileSync(p.at('node-outbox', 'a.json'), 'utf8'), 'first');
  assert.equal(fs.readFileSync(p.at('node-outbox', 'b.json'), 'utf8'), 'late');
  assert.deepEqual(p.names('node-review').filter((n) => !n.startsWith('.')), ['a.json', 'b.json']);
});

test('a record that changed during its review stays as it now is', async () => {
  const { node, base } = makeRepos();
  const p = makePipeline();
  p.put('a.json', drafted(node, base));
  const f = fake(APPROVED);
  await run(p, { review: (...args) => { p.put('a.json', '{"id":"new"}'); return f.review(...args); } });
  assert.equal(fs.readFileSync(p.at('node-review', 'a.json'), 'utf8'), '{"id":"new"}');
  assert.deepEqual(p.names('node-outbox'), []);
});

test('handing on moves every waiting record unreviewed, and nothing while a cloud lane that reviews is alive', async () => {
  const { node, base } = makeRepos();
  const p = makePipeline();
  p.put('a.json', drafted(node, base));
  p.put('b.json', drafted(node, base));
  const f = fake(APPROVED);
  await run(p, f, { handOn: true, reviewerAlive: () => true });
  assert.deepEqual(p.names('node-review'), ['a.json', 'b.json']);
  await run(p, f, { handOn: true, reviewerAlive: () => false });
  assert.deepEqual(p.names('node-review'), ['a.json', 'b.json']);
  assert.deepEqual(p.names('node-outbox'), []);
  assert.equal(f.calls.length, 0);
});

test('a cloud lane counts as alive by its daemon pid, not when it is switched off, dead, or told not to review', () => {
  const dir = temp('node-review-lanes-');
  fs.mkdirSync(path.join(dir, 'instances'));
  const lanes = path.join(dir, 'lanes.json');
  const lane = (extra = {}) => fs.writeFileSync(lanes, JSON.stringify([{ gpu: 'cloud', ollamaUrl: 'http://127.0.0.1:9', model: 'haiku', provider: 'cloud', preempt: 'never', ...extra }]));
  const beat = (hb) => fs.writeFileSync(path.join(dir, 'instances', 'worker-cloud.json'), JSON.stringify({ lastHeartbeat: '2020-01-01T00:00:00Z', pid: 2147483646, daemonPid: process.pid, status: 'working', ...hb }));
  const alive = () => cloudReviewerAlive(dir, { AGENT_MANAGER_LANES_PATH: lanes });
  lane();
  assert.equal(alive(), false);
  beat({});
  assert.equal(alive(), true);
  beat({ status: 'disabled' });
  assert.equal(alive(), false);
  beat({ daemonPid: 2147483646 });
  assert.equal(alive(), false);
  beat({});
  lane({ reviews: false });
  assert.equal(alive(), false);
});

test('the review process gives its JSON line; a crash or text without JSON is not a result', async () => {
  const dir = temp('node-review-script-');
  const script = path.join(dir, 's.js');
  const answer = (text) => { fs.writeFileSync(script, text); return defaultReview('/x/a.json', process.env, { script, limitMs: 60000 }); };
  assert.deepEqual(await answer('console.log(JSON.stringify({ succeeded: true, verdict: process.argv[2] }))'), { succeeded: true, verdict: '/x/a.json' });
  assert.match((await answer('process.exit(3)')).reason, /no result \(exit 3\)/);
  assert.equal((await answer('console.log("approved")')).succeeded, false);
});

test('at the time limit the review\'s whole process group is ended and the review has no result', async () => {
  const child = Object.assign(new EventEmitter(), { pid: 4242, stdout: new EventEmitter() });
  const kills = [];
  let options;
  const spawnFn = (bin, args, o) => { options = o; return child; };
  const killFn = (pid, signal) => { kills.push([pid, signal]); child.stdout.emit('data', '{"succeeded":true,"verdict":"approved"}'); child.emit('close', null); };
  const result = await defaultReview('/x/a.json', {}, { spawnFn, killFn, limitMs: 5 });
  assert.deepEqual(kills, [[-4242, 'SIGKILL']]);
  assert.equal(options.detached, true);
  assert.equal(options.stdio[2], 'inherit');
  assert.equal(result.succeeded, false);
  assert.match(result.reason, /time limit/);
});

test('the time limit is the review\'s own budgets and stays under the watchdog\'s zombie threshold', () => {
  const { WORKER_ZOMBIE_THRESHOLD_SECONDS } = require('./heartbeat-thresholds.js');
  assert.ok(reviewLimitMs({}) < WORKER_ZOMBIE_THRESHOLD_SECONDS * 1000);
  assert.equal(reviewLimitMs({ AGENT_MANAGER_REVIEW_VERIFY_BUDGET_MS: '1000', AGENT_MANAGER_CLIENT_SILENCE_MS: '10' }), 1040);
});
