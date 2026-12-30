'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for src/node-claim.js claimNext(): global ranking across pending and adhoc, same-directory order,
// no double claim, class filter, dependsOn gate, hub stickiness, stamped leasedTo with one ledger row,
// remote URL, and an empty queue returning null. Uses node:test / node:assert with a temp dir per test.
// Injects now and readRemote; opens no sockets, no child_process, no timers.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { claimNext } = require('./node-claim.js');
const { listLeases } = require('./lease-ledger.js');
const { pickClaimableTasks } = require('./next-claimable-task.js');

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-claim-'));
  const pipe = path.join(root, 'pipe');
  const pending = path.join(pipe, 'queue', 'pending');
  const adhoc = path.join(pipe, 'queue', 'adhoc');
  fs.mkdirSync(pending, { recursive: true });
  fs.mkdirSync(adhoc, { recursive: true });
  const nodesDir = path.join(root, 'nodes');
  fs.mkdirSync(nodesDir, { recursive: true });
  return { root, pipe, pending, adhoc, nodesDir, env: { AGENT_MANAGER_NODES_DIR: nodesDir } };
}

// secsAgo larger = older file = earlier in mtime-ascending claim order.
function writeTask(dir, id, fields = {}, secsAgo = 0) {
  const file = path.join(dir, `${id}.json`);
  fs.writeFileSync(file, JSON.stringify({ id, title: id, ...fields }));
  const t = Date.now() / 1000 - secsAgo;
  fs.utimesSync(file, t, t);
  return file;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

test('an empty queue returns null', () => {
  const { pipe, env } = setup();
  const r = claimNext({ claimant: 'node-a', pipelineDirs: [pipe], env, readRemote: () => '' });
  assert.strictEqual(r, null);
});

test('no double claim: node-a and node-b each get a different task, then the queue is empty', () => {
  const { pipe, pending, env } = setup();
  const now = Date.now();
  writeTask(pending, 'task-a', {}, 100);
  writeTask(pending, 'task-b', {}, 50);
  const r1 = claimNext({ claimant: 'node-a', pipelineDirs: [pipe], env, now, readRemote: () => '' });
  assert.ok(r1);
  assert.strictEqual(r1.lease.nodeId, 'node-a');
  const r2 = claimNext({ claimant: 'node-b', pipelineDirs: [pipe], env, now: now + 1, readRemote: () => '' });
  assert.ok(r2);
  assert.strictEqual(r2.lease.nodeId, 'node-b');
  assert.notStrictEqual(r2.task.id, r1.task.id, 'node-b must not get node-a\'s task');
  const r3 = claimNext({ claimant: 'node-c', pipelineDirs: [pipe], env, now: now + 2, readRemote: () => '' });
  assert.strictEqual(r3, null, 'queue should be empty after two claims');
});

test('class filter: only tasks whose taskClass is in classes are claimed', () => {
  const { pipe, pending, env } = setup();
  const now = Date.now();
  writeTask(pending, 'coding-task', { taskClass: 'coding' }, 100);
  writeTask(pending, 'review-task', { taskClass: 'review' }, 50);
  const r = claimNext({ claimant: 'node-a', classes: ['coding'], pipelineDirs: [pipe], env, now, readRemote: () => '' });
  assert.ok(r);
  assert.strictEqual(r.task.id, 'coding-task');
  assert.strictEqual(r.task.taskClass, 'coding');
});

test('dependsOn gate: a task with an unmet dependency is skipped in favour of a free one', () => {
  const { pipe, pending, env } = setup();
  const now = Date.now();
  // blocked-task depends on 'missing-task' which is not in the queue
  writeTask(pending, 'blocked-task', { dependsOn: ['missing-task'] }, 100);
  writeTask(pending, 'free-task', {}, 50);
  const r = claimNext({ claimant: 'node-a', pipelineDirs: [pipe], env, now, readRemote: () => '' });
  assert.ok(r);
  assert.strictEqual(r.task.id, 'free-task');
});

test('hub stickiness: node-b is blocked from a task on a branch node-a holds; node-a keeps its own branch', () => {
  const { pipe, pending, nodesDir, env } = setup();
  const now = Date.now();
  // Two tasks on the same branch, one on a different branch
  writeTask(pending, 'feat-task-1', { stacked: { branch: 'feat' } }, 200);
  writeTask(pending, 'feat-task-2', { stacked: { branch: 'feat' } }, 100);
  writeTask(pending, 'other-task', { stacked: { branch: 'other' } }, 50);
  // node-a claims first, gets feat-task-1 (higher priority / older)
  const rA = claimNext({ claimant: 'node-a', pipelineDirs: [pipe], env, now, readRemote: () => '' });
  assert.ok(rA);
  assert.strictEqual(rA.task.id, 'feat-task-1');
  // node-b tries to claim feat-task-2 (same branch as node-a's held task)
  const skipped = [];
  const rB = claimNext({ claimant: 'node-b', pipelineDirs: [pipe], env, now: now + 1, skipped, readRemote: () => '' });
  assert.ok(rB, 'node-b should get a task');
  assert.strictEqual(rB.task.id, 'other-task', 'node-b must not get the blocked task');
  assert.deepStrictEqual(skipped, [{ taskId: 'feat-task-2', reason: 'hub-blocked' }]);
});

test('a claim stamps leasedTo on the record and writes exactly one ledger row', () => {
  const { pipe, pending, nodesDir, env } = setup();
  const now = Date.now();
  writeTask(pending, 'stamp-task', {}, 100);
  const r = claimNext({ claimant: 'node-a', pipelineDirs: [pipe], env, now, readRemote: () => '' });
  assert.ok(r);
  const record = readJson(path.join(pending, 'stamp-task.json'));
  assert.strictEqual(record.leasedTo, 'node-a', 'leasedTo must be stamped on the record');
  const leases = listLeases(env);
  assert.strictEqual(leases.length, 1, 'exactly one ledger row after one claim');
  assert.strictEqual(leases[0].taskId, 'stamp-task');
  assert.strictEqual(leases[0].nodeId, 'node-a');
  assert.strictEqual(leases[0].state, 'lent');
});

test('remote URL: the claim reports the URL from the injected reader, and readRemoteUrl gives empty for a non-repo', () => {
  const { pipe, pending, env } = setup();
  const now = Date.now();
  writeTask(pending, 'url-task', {}, 100);
  const r = claimNext({
    claimant: 'node-a',
    pipelineDirs: [pipe],
    env,
    now,
    readRemote: (repoRoot) => repoRoot === pipe ? 'git@github.com:org/repo.git' : '',
  });
  assert.ok(r);
  assert.strictEqual(r.repo.remoteUrl, 'git@github.com:org/repo.git');
  const { readRemoteUrl } = require('./remote-url.js');
  const nonRepo = path.join(os.tmpdir(), 'node-claim-no-repo-' + Date.now());
  fs.mkdirSync(nonRepo, { recursive: true });
  assert.strictEqual(readRemoteUrl(nonRepo), '');
  fs.rmSync(nonRepo, { recursive: true, force: true });
});

test('ranks by priority globally: a human-queued adhoc task beats an older trouble_log task in pending', () => {
  const { pipe, pending, adhoc, env } = setup();
  const now = Date.now();
  writeTask(pending, 'low-task', { source: 'trouble_log' }, 500);
  writeTask(adhoc, 'high-task', { source: 'adhoc', humanQueued: true }, 10);
  const r = claimNext({ claimant: 'node-a', pipelineDirs: [pipe], env, now, readRemote: () => '' });
  assert.ok(r);
  assert.strictEqual(r.task.id, 'high-task', 'human-queued adhoc must be claimed before trouble_log in pending');
});

test('same directory: two tasks keep the pickClaimableTasks order', () => {
  const { pipe, pending, env } = setup();
  const now = Date.now();
  writeTask(pending, 'first-task', {}, 200);
  writeTask(pending, 'second-task', {}, 100);
  const expected = pickClaimableTasks(pending, 'wok', { nodeId: 'wok' }).map((n) => n.replace(/\.json$/, ''));
  const r1 = claimNext({ claimant: 'node-a', pipelineDirs: [pipe], env, now, readRemote: () => '' });
  const r2 = claimNext({ claimant: 'node-b', pipelineDirs: [pipe], env, now: now + 1, readRemote: () => '' });
  assert.ok(r1 && r2);
  assert.deepStrictEqual([r1.task.id, r2.task.id], expected.slice(0, 2));
});

test('sticky-last: a sticky task at the end of its per-directory list is claimed before an equal-rank non-sticky head', () => {
  const { lendLease } = require('./lease-ledger.js');
  const { pipe, pending, env } = setup();
  const now = Date.now();
  // node-a holds a live lease on a task of branch 'feat', which makes 'feat' sticky for node-a.
  writeTask(pending, 'held-feat', { stacked: { branch: 'feat' } }, 300);
  lendLease('held-feat', 'node-a', { ttlMs: 3600000, now, env });
  // Equal rank, but the non-sticky head is older, so the sticky task sits last in the directory list.
  writeTask(pending, 'head-task', {}, 200);
  writeTask(pending, 'sticky-task', { stacked: { branch: 'feat' } }, 100);
  const r = claimNext({ claimant: 'node-a', pipelineDirs: [pipe], env, now, readRemote: () => '' });
  assert.ok(r);
  assert.strictEqual(r.task.id, 'sticky-task', 'sticky task must win over an older equal-rank head');
});

test('mtime tie-break: among equal-rank non-sticky tasks, the older file is claimed first', () => {
  const { pipe, pending, env } = setup();
  const now = Date.now();
  writeTask(pending, 'newer-task', {}, 100);
  writeTask(pending, 'older-task', {}, 500);
  const r = claimNext({ claimant: 'node-b', pipelineDirs: [pipe], env, now, readRemote: () => '' });
  assert.ok(r);
  assert.strictEqual(r.task.id, 'older-task');
});

test('mtime tie-break across directories: equal rank, the older file wins over an earlier list', () => {
  const { pipe, pending, adhoc, env } = setup();
  const now = Date.now();
  // Same source, so the same rank. The pending list comes first, so only the mtime compare can make the older adhoc task win.
  writeTask(pending, 'pending-newer', { source: 'trouble_log' }, 10);
  writeTask(adhoc, 'adhoc-older', { source: 'trouble_log' }, 500);
  const r = claimNext({ claimant: 'node-a', pipelineDirs: [pipe], env, now, readRemote: () => '' });
  assert.ok(r);
  assert.strictEqual(r.task.id, 'adhoc-older');
});

test('premiumPriority: a premium adhoc task beats a normal pending task', () => {
  const { pipe, pending, adhoc, env } = setup();
  const now = Date.now();
  writeTask(pending, 'normal-task', {}, 500);
  writeTask(adhoc, 'premium-task', { source: 'adhoc', premiumPriority: true }, 10);
  const r = claimNext({ claimant: 'node-a', pipelineDirs: [pipe], env, now, readRemote: () => '' });
  assert.ok(r);
  assert.strictEqual(r.task.id, 'premium-task');
});

// ---- eligibility filter for AGENT_MANAGER_NODE_FILTERED_DIRS ----
const { eligibleForNode, filteredDirs, filterDomains } = require('./node-claim.js');

test('eligibleForNode: false for stacked, non-manual sources, an out-of-list domain, and another repo', () => {
  const opts = { pipelineDir: '/tmp/some-pipe', domains: ['adhoc'] };
  const base = { source: 'manual', domain: 'adhoc' };
  assert.strictEqual(eligibleForNode({ ...base, stacked: { branch: 'b' } }, opts), false);
  assert.strictEqual(eligibleForNode({ ...base, source: 'deep_dive' }, opts), false);
  assert.strictEqual(eligibleForNode({ ...base, source: 'derived_task' }, opts), false);
  assert.strictEqual(eligibleForNode({ ...base, source: 'arch_review' }, opts), false);
  assert.strictEqual(eligibleForNode({ ...base, domain: 'review' }, opts), false);
  assert.strictEqual(eligibleForNode({ ...base, generatedForRepoRoot: '/tmp/another-repo' }, opts), false);
});

test('eligibleForNode: true for plain manual adhoc, premium, falsy stacked, and same-repo records', () => {
  const dir = '/tmp/some-pipe';
  const opts = { pipelineDir: dir, domains: ['adhoc'] };
  const base = { source: 'manual', domain: 'adhoc' };
  assert.strictEqual(eligibleForNode(base, opts), true);
  assert.strictEqual(eligibleForNode({ ...base, premiumPriority: true }, opts), true);
  assert.strictEqual(eligibleForNode({ ...base, stacked: false }, opts), true);
  assert.strictEqual(eligibleForNode({ ...base, generatedForRepoRoot: dir }, opts), true);
});

test('filteredDirs and filterDomains parse, trim, drop blanks, and apply the default', () => {
  assert.deepStrictEqual(filteredDirs({}), []);
  assert.deepStrictEqual(
    filteredDirs({ AGENT_MANAGER_NODE_FILTERED_DIRS: ' /tmp/a , ,/tmp/b/ ,' }),
    [path.resolve('/tmp/a'), path.resolve('/tmp/b')],
  );
  assert.deepStrictEqual(filterDomains({}), ['adhoc', 'default']);
  assert.deepStrictEqual(filterDomains({ AGENT_MANAGER_NODE_FILTER_DOMAINS: '  ' }), ['adhoc', 'default']);
  assert.deepStrictEqual(filterDomains({ AGENT_MANAGER_NODE_FILTER_DOMAINS: ' adhoc , review ,' }), ['adhoc', 'review']);
});

test('filtered dir: claimNext takes only the eligible manual task and skips the rest as not-eligible-for-node', () => {
  const { root, pipe, pending, env } = setup();
  const now = Date.now();
  writeTask(pending, 'stacked-task', { source: 'manual', domain: 'adhoc', stacked: { branch: 'feat' } }, 400);
  writeTask(pending, 'deep-task', { source: 'deep_dive', domain: 'adhoc' }, 300);
  writeTask(pending, 'other-repo-task', { source: 'manual', domain: 'adhoc', generatedForRepoRoot: path.join(root, 'other-repo') }, 200);
  writeTask(pending, 'eligible-task', { source: 'manual', domain: 'adhoc', premiumPriority: true }, 100);
  const fenv = { ...env, AGENT_MANAGER_NODE_FILTERED_DIRS: pipe };
  const skipped = [];
  const r = claimNext({ claimant: 'node-a', pipelineDirs: [pipe], env: fenv, now, skipped, readRemote: () => '' });
  assert.ok(r);
  assert.strictEqual(r.task.id, 'eligible-task');
  const reasons = skipped.map((s) => `${s.taskId}:${s.reason}`).sort();
  assert.deepStrictEqual(reasons, [
    'deep-task:not-eligible-for-node',
    'other-repo-task:not-eligible-for-node',
    'stacked-task:not-eligible-for-node',
  ]);
});

test('unlisted dir: claimNext claims the first record exactly as before, with no not-eligible-for-node entries', () => {
  const { pipe, pending, env } = setup();
  const now = Date.now();
  writeTask(pending, 'stacked-task', { source: 'deep_dive', stacked: { branch: 'feat' } }, 300);
  writeTask(pending, 'deep-task', { source: 'deep_dive' }, 100);
  const fenv = { ...env, AGENT_MANAGER_NODE_FILTERED_DIRS: path.join(os.tmpdir(), 'not-this-pipe') };
  const skipped = [];
  const r = claimNext({ claimant: 'node-a', pipelineDirs: [pipe], env: fenv, now, skipped, readRemote: () => '' });
  assert.ok(r);
  assert.strictEqual(r.task.id, 'stacked-task');
  assert.strictEqual(skipped.filter((s) => s.reason === 'not-eligible-for-node').length, 0);
});

// ---- Four tests for the widened default domain list (owner decision 2026-11-16): default must include 'default' so the swarm can take Feature Forge tasks ----

test('eligibleForNode: a manual, non-stacked, domain default record is claimable with the default domains', () => {
  const opts = { pipelineDir: '/tmp/some-pipe', domains: ['adhoc', 'default'] };
  const base = { source: 'manual', domain: 'default' };
  assert.strictEqual(eligibleForNode(base, opts), true);
  assert.strictEqual(eligibleForNode({ ...base, stacked: { branch: 'feat' } }, opts), false);
  assert.strictEqual(eligibleForNode({ ...base, source: 'hub' }, opts), false);
  assert.strictEqual(eligibleForNode({ ...base, generatedForRepoRoot: '/tmp/another-repo' }, opts), false);
});

test('eligibleForNode: a non-manual, domain default record is not claimable', () => {
  const opts = { pipelineDir: '/tmp/some-pipe', domains: ['adhoc', 'default'] };
  assert.strictEqual(eligibleForNode({ source: 'hub', domain: 'default' }, opts), false);
  assert.strictEqual(eligibleForNode({ source: 'deep_dive', domain: 'default' }, opts), false);
  assert.strictEqual(eligibleForNode({ source: 'derived_task', domain: 'default' }, opts), false);
});

test('eligibleForNode: a stacked, domain default record is not claimable', () => {
  const opts = { pipelineDir: '/tmp/some-pipe', domains: ['adhoc', 'default'] };
  assert.strictEqual(eligibleForNode({ source: 'manual', domain: 'default', stacked: { branch: 'feat' } }, opts), false);
  assert.strictEqual(eligibleForNode({ source: 'manual', domain: 'default', stacked: true }, opts), false);
});

test('filterDomains: an explicit AGENT_MANAGER_NODE_FILTER_DOMAINS=adhoc still excludes default', () => {
  const opts = { pipelineDir: '/tmp/some-pipe', domains: filterDomains({ AGENT_MANAGER_NODE_FILTER_DOMAINS: 'adhoc' }) };
  assert.deepStrictEqual(opts.domains, ['adhoc']);
  assert.strictEqual(eligibleForNode({ source: 'manual', domain: 'default' }, opts), false);
  assert.strictEqual(eligibleForNode({ source: 'manual', domain: 'adhoc' }, opts), true);
});

test('filtered dir: an ineligible copy does not shadow an eligible same-id copy in an unlisted dir', () => {
  const { root, pipe, pending, env } = setup();
  const pipe2 = path.join(root, 'pipe2');
  const pending2 = path.join(pipe2, 'queue', 'pending');
  fs.mkdirSync(pending2, { recursive: true });
  writeTask(pending, 'dup-task', { source: 'deep_dive', domain: 'adhoc' }, 300);
  writeTask(pending2, 'dup-task', { source: 'manual', domain: 'adhoc' }, 100);
  const fenv = { ...env, AGENT_MANAGER_NODE_FILTERED_DIRS: pipe };
  const skipped = [];
  const r = claimNext({ claimant: 'node-a', pipelineDirs: [pipe, pipe2], env: fenv, now: Date.now(), skipped, readRemote: () => '' });
  assert.ok(r);
  assert.strictEqual(r.task.id, 'dup-task');
  assert.strictEqual(r.repo.root, pipe2);
  assert.deepStrictEqual(skipped, [{ taskId: 'dup-task', reason: 'not-eligible-for-node' }]);
});

test('claimNext skips a task the claimant node already reported blocked twice, and offers it to another claimant', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-claim-blocked-'));
  const pipelineDir = path.join(dir, 'pipe');
  fs.mkdirSync(path.join(pipelineDir, 'queue', 'adhoc'), { recursive: true });
  const env = { HOME: '/nonexistent-home', AGENT_MANAGER_NODES_DIR: path.join(dir, 'nodes'), AGENT_MANAGER_NODE_ID: 'wok' };
  const record = { id: 'tb1', title: 'tb1', domain: 'adhoc', source: 'manual', history: [{ stage: 'node-blocked grimm' }, { stage: 'node-blocked grimm' }] };
  fs.writeFileSync(path.join(pipelineDir, 'queue', 'adhoc', 'tb1.json'), JSON.stringify(record));
  const skipped = [];
  assert.equal(claimNext({ claimant: 'grimm', pipelineDirs: [pipelineDir], env, skipped }), null);
  assert.ok(skipped.some((x) => x.taskId === 'tb1' && x.reason === 'node-blocked-twice'));
  const other = claimNext({ claimant: 'other-node', pipelineDirs: [pipelineDir], env });
  assert.equal(other.task.id, 'tb1');
});

test('claimNext still offers a task the claimant node reported blocked only once', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-claim-blocked1-'));
  const pipelineDir = path.join(dir, 'pipe');
  fs.mkdirSync(path.join(pipelineDir, 'queue', 'adhoc'), { recursive: true });
  const env = { HOME: '/nonexistent-home', AGENT_MANAGER_NODES_DIR: path.join(dir, 'nodes'), AGENT_MANAGER_NODE_ID: 'wok' };
  fs.writeFileSync(path.join(pipelineDir, 'queue', 'adhoc', 'tb2.json'), JSON.stringify({ id: 'tb2', title: 'tb2', domain: 'adhoc', source: 'manual', history: [{ stage: 'node-blocked grimm' }] }));
  assert.equal(claimNext({ claimant: 'grimm', pipelineDirs: [pipelineDir], env }).task.id, 'tb2');
});

test('requireRemote: a task whose project has no origin URL is skipped before any lease is taken, and the next one with a remote is claimed', () => {
  const { pipe, pending, env } = setup();
  const other = path.join(path.dirname(pipe), 'pipe-with-remote');
  fs.mkdirSync(path.join(other, 'queue', 'pending'), { recursive: true });
  writeTask(pending, 'no-remote-task', {}, 200);
  writeTask(path.join(other, 'queue', 'pending'), 'remote-task', {}, 100);
  const skipped = [];
  const r = claimNext({
    claimant: 'node-a', pipelineDirs: [pipe, other], env, now: Date.now(), skipped, requireRemote: true,
    readRemote: (dir) => (dir === other ? 'git@github.com:org/repo.git' : ''),
  });
  assert.ok(r, 'the task with a remote is claimed');
  assert.strictEqual(r.task.id, 'remote-task');
  assert.deepStrictEqual(skipped.filter((x) => x.reason === 'no-remote'), [{ taskId: 'no-remote-task', reason: 'no-remote' }]);
  assert.deepStrictEqual(listLeases(env).map((l) => l.taskId), ['remote-task'], 'no lease row for the skipped task');
  assert.strictEqual(readJson(path.join(pending, 'no-remote-task.json')).leasedTo, undefined, 'the skipped record is not stamped');
});

test('requireRemote: a task that names its repo (generatedForRepoRoot) uses that repo\'s remote, not the pipeline dir\'s', () => {
  const { root, pipe, pending, env } = setup();
  const separate = path.join(root, 'separate');
  fs.mkdirSync(separate);
  writeTask(pending, 'named-repo-task', { generatedForRepoRoot: separate }, 100);
  const asked = [];
  const r = claimNext({
    claimant: 'node-a', pipelineDirs: [pipe], env, now: Date.now(), skipped: [], requireRemote: true,
    readRemote: (dir) => { asked.push(dir); return dir === separate ? 'git@github.com:org/separate.git' : ''; },
  });
  assert.ok(r, 'claimed although the pipeline dir itself has no remote');
  assert.strictEqual(r.task.id, 'named-repo-task');
  assert.deepStrictEqual(r.repo, { root: separate, remoteUrl: 'git@github.com:org/separate.git' });
  assert.deepStrictEqual(asked, [separate]);
});

test('requireRemote off (the default) still lends a task whose project has no origin URL', () => {
  const { pipe, pending, env } = setup();
  writeTask(pending, 'plain-task', {}, 100);
  const r = claimNext({ claimant: 'node-a', pipelineDirs: [pipe], env, now: Date.now(), readRemote: () => '' });
  assert.ok(r);
  assert.strictEqual(r.repo.remoteUrl, '');
});

test('requireRemote reads each project dir once per claim', () => {
  const { pipe, pending, env } = setup();
  writeTask(pending, 'a', {}, 300);
  writeTask(pending, 'b', {}, 200);
  writeTask(pending, 'c', {}, 100);
  let calls = 0;
  claimNext({ claimant: 'node-a', pipelineDirs: [pipe], env, now: Date.now(), requireRemote: true, readRemote: () => { calls += 1; return ''; } });
  assert.strictEqual(calls, 1);
});

// Held ids and stamped escalations (owner 2026-12-10: escalations to grimm were never claimed because grimm held an old copy).
test('a held task is skipped as node-holds-it when it is not stamped for the claimant', () => {
  const { pipe, pending, env } = setup();
  writeTask(pending, 'old-work', {}, 100);
  const skipped = [];
  const r = claimNext({ claimant: 'node-a', pipelineDirs: [pipe], env, now: Date.now(), readRemote: () => '', held: ['old-work'], skipped });
  assert.strictEqual(r, null);
  assert.deepEqual(skipped.filter((s) => s.taskId === 'old-work').map((s) => s.reason), ['node-holds-it']);
});

test('a task stamped for the claimant is offered even when the node holds it (escalation)', () => {
  const { pipe, pending, env } = setup();
  writeTask(pending, 'escalated', { pinnedWorker: 'node-a' }, 100);
  const r = claimNext({ claimant: 'node-a', pipelineDirs: [pipe], env, now: Date.now(), readRemote: () => '', held: ['escalated'] });
  assert.ok(r, 'the stamped task must be offered');
  assert.strictEqual(r.task.id, 'escalated');
  assert.strictEqual(r.lease.nodeId, 'node-a');
});

test('a task stamped for the claimant is not lent again while the node still has it in flight, also after its lease ran out', () => {
  const { pipe, pending, env } = setup();
  writeTask(pending, 'escalated', { pinnedWorker: 'node-a' }, 100);
  const base = { claimant: 'node-a', pipelineDirs: [pipe], env, readRemote: () => '' };
  const t0 = Date.now();
  assert.strictEqual(claimNext({ ...base, now: t0 }).task.id, 'escalated', 'the first claim is lent');
  const later = t0 + 2 * 3600000; // past the one hour lease; the node's finished draft still waits to be sent
  const skipped = [];
  assert.strictEqual(claimNext({ ...base, now: later, held: ['escalated'], inflight: ['escalated'], skipped }), null);
  assert.deepEqual(skipped, [{ taskId: 'escalated', reason: 'node-holds-it' }]);
  assert.strictEqual(readJson(path.join(pending, 'escalated.json')).leasedTo, undefined, 'the record is not stamped');
  const again = claimNext({ ...base, now: later, held: ['escalated'], inflight: [] });
  assert.strictEqual(again.task.id, 'escalated', 'an ended copy on the node still does not stop an escalation');
});

test('a stamped task in flight does not stop the claim from taking the next task', () => {
  const { pipe, pending, env } = setup();
  writeTask(pending, 'escalated', { pinnedWorker: 'node-a' }, 200);
  writeTask(pending, 'next-one', {}, 100);
  const r = claimNext({ claimant: 'node-a', pipelineDirs: [pipe], env, now: Date.now(), readRemote: () => '', held: ['escalated'], inflight: ['escalated'] });
  assert.strictEqual(r.task.id, 'next-one');
});

test('a held task stamped for another node is still not offered', () => {
  const { pipe, pending, env } = setup();
  writeTask(pending, 'theirs', { pinnedWorker: 'node-b' }, 100);
  const r = claimNext({ claimant: 'node-a', pipelineDirs: [pipe], env, now: Date.now(), readRemote: () => '', held: ['theirs'] });
  assert.strictEqual(r, null);
});

// Which repo a task is claimed for (2026-12-10: pipeline-ops FF-2 had no generatedForRepoRoot, the claim read the remote of the
// pipeline dir, found none and skipped it silently while it was stamped for grimm).
function projectsFile(root, entries) {
  const file = path.join(root, 'projects.json');
  fs.writeFileSync(file, JSON.stringify(entries));
  return file;
}

test('a task without generatedForRepoRoot in a split pipeline dir is claimed for the registered project repo root', () => {
  const { root, pipe, pending, env } = setup();
  const repo = path.join(root, 'the-repo');
  fs.mkdirSync(repo);
  env.AGENT_MANAGER_PROJECTS_PATH = projectsFile(root, [{ label: 'x', repoRoot: repo, pipelineDir: pipe }]);
  writeTask(pending, 'split-task', {}, 100);
  const asked = [];
  const r = claimNext({ claimant: 'node-a', pipelineDirs: [pipe], env, now: Date.now(), requireRemote: true, readRemote: (dir) => { asked.push(dir); return dir === repo ? 'https://example.invalid/the-repo.git' : ''; } });
  assert.ok(r, 'the task must be offered');
  assert.strictEqual(r.task.id, 'split-task');
  assert.strictEqual(r.repo.root, repo);
  assert.strictEqual(r.repo.remoteUrl, 'https://example.invalid/the-repo.git');
  assert.ok(!asked.includes(pipe), 'the pipeline dir is not asked for a remote when a project is registered for it');
});

test('generatedForRepoRoot still wins over the registered project', () => {
  const { root, pipe, pending, env } = setup();
  const named = path.join(root, 'named-repo');
  fs.mkdirSync(named);
  env.AGENT_MANAGER_PROJECTS_PATH = projectsFile(root, [{ label: 'x', repoRoot: path.join(root, 'other'), pipelineDir: pipe }]);
  writeTask(pending, 'named-task', { generatedForRepoRoot: named }, 100);
  const r = claimNext({ claimant: 'node-a', pipelineDirs: [pipe], env, now: Date.now(), requireRemote: true, readRemote: (dir) => (dir === named ? 'https://example.invalid/named.git' : '') });
  assert.ok(r);
  assert.strictEqual(r.repo.root, named);
});

test('a pipeline dir no project names falls back to itself, and with no remote the task is skipped as no-remote', () => {
  const { root, pipe, pending, env } = setup();
  env.AGENT_MANAGER_PROJECTS_PATH = projectsFile(root, [{ label: 'y', repoRoot: path.join(root, 'y'), pipelineDir: path.join(root, 'y-pipeline') }]);
  writeTask(pending, 'orphan', {}, 100);
  const skipped = [];
  const asked = [];
  const r = claimNext({ claimant: 'node-a', pipelineDirs: [pipe], env, now: Date.now(), requireRemote: true, skipped, readRemote: (dir) => { asked.push(dir); return ''; } });
  assert.strictEqual(r, null);
  assert.deepEqual(asked, [pipe]);
  assert.deepEqual(skipped.map((s) => s.reason), ['no-remote']);
});

test('an unreadable projects file falls back to the pipeline dir', () => {
  const { root, pipe, pending, env } = setup();
  env.AGENT_MANAGER_PROJECTS_PATH = path.join(root, 'missing.json');
  writeTask(pending, 't', {}, 100);
  const r = claimNext({ claimant: 'node-a', pipelineDirs: [pipe], env, now: Date.now(), requireRemote: true, readRemote: (dir) => (dir === pipe ? 'https://example.invalid/p.git' : '') });
  assert.ok(r);
  assert.strictEqual(r.repo.root, pipe);
});

test('a changed projects file is read again (the cache follows the file)', () => {
  const { root, pipe, pending, env } = setup();
  const repo = path.join(root, 'late-repo');
  const file = projectsFile(root, []);
  env.AGENT_MANAGER_PROJECTS_PATH = file;
  writeTask(pending, 'late', {}, 100);
  const remote = (dir) => (dir === repo ? 'https://example.invalid/late.git' : '');
  assert.strictEqual(claimNext({ claimant: 'node-a', pipelineDirs: [pipe], env, now: Date.now(), requireRemote: true, readRemote: remote }), null);
  fs.writeFileSync(file, JSON.stringify([{ label: 'late', repoRoot: repo, pipelineDir: pipe }]));
  const later = Date.now() / 1000 + 60;
  fs.utimesSync(file, later, later);
  const r = claimNext({ claimant: 'node-a', pipelineDirs: [pipe], env, now: Date.now() + 1000, requireRemote: true, readRemote: remote });
  assert.ok(r, 'the registration added to the file must be seen');
  assert.strictEqual(r.repo.root, repo);
});

test('a project registered under a symlinked pipeline path still matches (projects.json lists some projects under two mount paths)', () => {
  const { root, pipe, pending, env } = setup();
  const repo = path.join(root, 'linked-repo');
  const alias = path.join(root, 'pipe-alias');
  fs.symlinkSync(pipe, alias);
  env.AGENT_MANAGER_PROJECTS_PATH = projectsFile(root, [{ label: 'linked', repoRoot: repo, pipelineDir: alias }]);
  writeTask(pending, 'linked-task', {}, 100);
  const r = claimNext({ claimant: 'node-a', pipelineDirs: [pipe], env, now: Date.now(), requireRemote: true, readRemote: (dir) => (dir === repo ? 'https://example.invalid/linked.git' : '') });
  assert.ok(r, 'the symlinked registration must match');
  assert.strictEqual(r.repo.root, repo);
});

// Cap check (HUB0617 / HUB0801): claimNext refuses to lend once a node holds its concurrency cap of outstanding leases.
// Each test uses its own temp nodes dir (AGENT_MANAGER_NODES_DIR), so the real ledger is never touched.
test('at cap: claimNext returns the cap reason and takes no new lease', () => {
  const { lendLease } = require('./lease-ledger.js');
  const { root, env } = setup();
  const now = 1000000;
  const capEnv = { ...env, AGENT_MANAGER_NODE_MAX_OUTSTANDING: '2' };
  try {
    lendLease('task-a', 'grimm', { ttlMs: 600000, now, env: capEnv });
    lendLease('task-b', 'grimm', { ttlMs: 600000, now, env: capEnv });
    const before = listLeases(capEnv).length;
    const res = claimNext({ nodeId: 'grimm', env: capEnv, now, pipelineDirs: [] });
    assert.equal(res.task, null);
    assert.equal(res.reason, 'at cap: 2 of 2 leases held');
    assert.equal(listLeases(capEnv).length, before);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('below cap: the guard does not fire (no cap reason returned)', () => {
  const { lendLease } = require('./lease-ledger.js');
  const { root, env } = setup();
  const now = 1000000;
  const capEnv = { ...env, AGENT_MANAGER_NODE_MAX_OUTSTANDING: '3' };
  try {
    lendLease('task-a', 'grimm', { ttlMs: 600000, now, env: capEnv });
    lendLease('task-b', 'grimm', { ttlMs: 600000, now, env: capEnv });
    assert.equal(claimNext({ nodeId: 'grimm', env: capEnv, now, pipelineDirs: [] }), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('no nodeId: the guard is skipped even when the ledger is over the cap', () => {
  const { lendLease } = require('./lease-ledger.js');
  const { root, env } = setup();
  const now = 1000000;
  const capEnv = { ...env, AGENT_MANAGER_NODE_MAX_OUTSTANDING: '2' };
  try {
    lendLease('task-a', 'grimm', { ttlMs: 600000, now, env: capEnv });
    lendLease('task-b', 'grimm', { ttlMs: 600000, now, env: capEnv });
    assert.equal(claimNext({ nodeId: null, claimant: 'grimm', env: capEnv, now, pipelineDirs: [] }), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const { writeQueue } = require('./dispatch-queue-store.js');
const { randomUUID } = require('crypto');

// Runs fn with AGENT_MANAGER_DISPATCH_QUEUE pointing at a temp queue holding one node entry for taskId.
function withDispatchQueue(pipe, taskId, fn) {
  const prev = process.env.AGENT_MANAGER_DISPATCH_QUEUE;
  process.env.AGENT_MANAGER_DISPATCH_QUEUE = path.join(pipe, 'dispatch-queue.json');
  try {
    writeQueue([{ id: randomUUID(), taskId, project: pipe, laneTypes: ['node'], size: 'normal', reason: 'node-claim test' }]);
    return fn();
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_DISPATCH_QUEUE; else process.env.AGENT_MANAGER_DISPATCH_QUEUE = prev;
  }
}

test('dispatch path: a record moved out of pending inside the remote lookup is not created again', () => {
  const { pipe, pending, env } = setup();
  const now = Date.now();
  const file = writeTask(pending, 'moved-task', {}, 100);
  const skipped = [];
  const r = withDispatchQueue(pipe, 'moved-task', () => claimNext({
    claimant: 'node-a', dispatchQueue: true, pipelineDirs: [pipe], env, now, skipped,
    readRemote: () => { fs.renameSync(file, path.join(pipe, 'moved-away.json')); return ''; },
  }));
  assert.strictEqual(r, null);
  assert.strictEqual(fs.existsSync(file), false, 'the moved record must not be created again');
  assert.ok(skipped.some((s) => s.taskId === 'moved-task' && s.reason === 'moved-before-stamp'));
});

test('dispatch path: an amend made inside the remote lookup is stamped and is the text the node builds', () => {
  const { pipe, pending, env } = setup();
  const now = Date.now();
  const file = writeTask(pending, 'amend-task', { title: 'original text' }, 100);
  const r = withDispatchQueue(pipe, 'amend-task', () => claimNext({
    claimant: 'node-a', dispatchQueue: true, pipelineDirs: [pipe], env, now,
    readRemote: () => { fs.writeFileSync(file, JSON.stringify({ id: 'amend-task', title: 'amended text' })); return ''; },
  }));
  assert.ok(r);
  assert.strictEqual(r.task.title, 'amended text');
  const record = readJson(file);
  assert.strictEqual(record.title, 'amended text');
  assert.strictEqual(record.leasedTo, 'node-a');
});

// Runs fn with a temp dispatch queue holding one node entry for taskId, claimed by lane worker-x 2000 seconds ago. worker-x's instance file says it is working on workingOn.
function withLaneClaim(pipe, { taskId, now, workingOn }, fn) {
  const prevQueue = process.env.AGENT_MANAGER_DISPATCH_QUEUE;
  const prevInstances = process.env.AGENT_MANAGER_INSTANCES_DIR;
  const instances = path.join(pipe, 'instances');
  fs.mkdirSync(instances, { recursive: true });
  fs.writeFileSync(path.join(instances, 'worker-x.json'), JSON.stringify({ instanceId: 'worker-x', status: 'working', currentTaskId: workingOn, lastHeartbeat: new Date(now).toISOString() }));
  process.env.AGENT_MANAGER_DISPATCH_QUEUE = path.join(pipe, 'dispatch-queue.json');
  process.env.AGENT_MANAGER_INSTANCES_DIR = instances;
  try {
    writeQueue([{ id: randomUUID(), taskId, project: pipe, laneTypes: ['node'], size: 'normal', reason: 'node-claim test', claimedBy: 'worker-x', claimedAt: new Date(now - 2000 * 1000).toISOString() }]);
    return fn();
  } finally {
    if (prevQueue === undefined) delete process.env.AGENT_MANAGER_DISPATCH_QUEUE; else process.env.AGENT_MANAGER_DISPATCH_QUEUE = prevQueue;
    if (prevInstances === undefined) delete process.env.AGENT_MANAGER_INSTANCES_DIR; else process.env.AGENT_MANAGER_INSTANCES_DIR = prevInstances;
  }
}

test('dispatch path: a stale claim held by a lane working another task is handed to the node in the same request', () => {
  const { pipe, pending, env } = setup();
  const now = Date.now();
  writeTask(pending, 'stale-task', {}, 100);
  const r = withLaneClaim(pipe, { taskId: 'stale-task', now, workingOn: 'other-task' }, () => claimNext({
    claimant: 'node-a', dispatchQueue: true, pipelineDirs: [pipe], env, now, readRemote: () => '',
  }));
  assert.ok(r);
  assert.strictEqual(r.task.id, 'stale-task');
});

test('dispatch path: a claim whose lane is working that task is not handed to the node', () => {
  const { pipe, pending, env } = setup();
  const now = Date.now();
  writeTask(pending, 'held-task', {}, 100);
  const r = withLaneClaim(pipe, { taskId: 'held-task', now, workingOn: 'held-task' }, () => claimNext({
    claimant: 'node-a', dispatchQueue: true, pipelineDirs: [pipe], env, now, readRemote: () => '',
  }));
  assert.strictEqual(r, null);
});

test('dispatch path: a throwing release does not stop the claim', () => {
  const { pipe, pending, env } = setup();
  const now = Date.now();
  writeTask(pending, 'free-task', {}, 100);
  const r = withDispatchQueue(pipe, 'free-task', () => claimNext({
    claimant: 'node-a', dispatchQueue: true, pipelineDirs: [pipe], env, now, readRemote: () => '',
    releaseClaims: () => { throw new Error('release boom'); },
  }));
  assert.ok(r);
  assert.strictEqual(r.task.id, 'free-task');
});

// Lanes folder (2026-12-24): the hand-out service runs with no pipeline folder in its settings, so the lanes must be judged in the folder they write to,
// not in <queue dir>/instances. Each case clears AGENT_MANAGER_PIPELINE_DIR and AGENT_MANAGER_INSTANCES_DIR and keeps the queue apart from the lanes folder.
const { STALE_HEARTBEAT_SECONDS } = require('./heartbeat-thresholds.js');
function withLaneFolder(fn) {
  const keys = ['AGENT_MANAGER_DISPATCH_QUEUE', 'AGENT_MANAGER_INSTANCES_DIR', 'AGENT_MANAGER_PIPELINE_DIR'];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const s = setup();
  const lanes = path.join(s.root, 'lanes');
  fs.mkdirSync(lanes, { recursive: true });
  const queueDir = path.join(s.root, 'state');
  fs.mkdirSync(queueDir, { recursive: true });
  process.env.AGENT_MANAGER_DISPATCH_QUEUE = path.join(queueDir, 'dispatch-queue.json');
  delete process.env.AGENT_MANAGER_INSTANCES_DIR;
  delete process.env.AGENT_MANAGER_PIPELINE_DIR;
  try {
    return fn({ ...s, lanes });
  } finally {
    for (const k of keys) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; }
  }
}
// Queue: 'lane-task' claimed by worker-cloud2 two minutes ago, then the unclaimed 'free-task'. The lane file says worker-cloud2 works on lane-task.
function laneWorld({ pipe, pending, lanes }, now, heartbeatAgoMs) {
  writeTask(pending, 'lane-task', {}, 200);
  writeTask(pending, 'free-task', {}, 100);
  fs.writeFileSync(path.join(lanes, 'worker-cloud2.json'), JSON.stringify({ instanceId: 'worker-cloud2', status: 'working', currentTaskId: 'lane-task', lastHeartbeat: new Date(now - heartbeatAgoMs).toISOString() }));
  writeQueue([
    { id: randomUUID(), taskId: 'lane-task', project: pipe, laneTypes: ['node'], size: 'normal', reason: 'r', claimedBy: 'worker-cloud2', claimedAt: new Date(now - 120 * 1000).toISOString(), takenAt: new Date(now - 120 * 1000).toISOString() },
    { id: randomUUID(), taskId: 'free-task', project: pipe, laneTypes: ['node'], size: 'normal', reason: 'r' },
  ]);
}
const laneOf = (taskId) => require('./dispatch-queue-store.js').readQueue().find((e) => e.taskId === taskId).claimedBy;

test('lanes folder: an entry a lane works on with a fresh heartbeat keeps its claim, and the next unclaimed entry is handed out in the same request', () => {
  withLaneFolder((w) => {
    const now = Date.now();
    laneWorld(w, now, 5 * 1000);
    const r = claimNext({ claimant: 'node-a', dispatchQueue: true, pipelineDirs: [w.pipe], env: w.env, now, readRemote: () => '', instancesDir: w.lanes });
    assert.ok(r);
    assert.strictEqual(r.task.id, 'free-task');
    assert.strictEqual(laneOf('lane-task'), 'worker-cloud2');
    assert.strictEqual(laneOf('free-task'), 'node-a');
  });
});

test('lanes folder: an entry whose lane heartbeat is stale is still taken over', () => {
  withLaneFolder((w) => {
    const now = Date.now();
    laneWorld(w, now, (STALE_HEARTBEAT_SECONDS + 60) * 1000);
    const r = claimNext({ claimant: 'node-a', dispatchQueue: true, pipelineDirs: [w.pipe], env: w.env, now, readRemote: () => '', instancesDir: w.lanes });
    assert.ok(r);
    assert.notStrictEqual(laneOf('lane-task'), 'worker-cloud2', 'the dead lane loses its claim');
  });
});

test('lanes folder: AGENT_MANAGER_INSTANCES_DIR in the settings alone is the lanes folder', () => {
  withLaneFolder((w) => {
    const now = Date.now();
    laneWorld(w, now, 5 * 1000);
    const r = claimNext({ claimant: 'node-a', dispatchQueue: true, pipelineDirs: [w.pipe], env: { ...w.env, AGENT_MANAGER_INSTANCES_DIR: w.lanes }, now, readRemote: () => '' });
    assert.ok(r);
    assert.strictEqual(r.task.id, 'free-task');
    assert.strictEqual(laneOf('lane-task'), 'worker-cloud2');
  });
});

test('lanes folder: with no setting and no option the core checkout\'s instances folder is judged (release and claim)', () => {
  withLaneFolder((w) => {
    const now = Date.now();
    writeTask(w.pending, 'free-task', {}, 100);
    writeQueue([{ id: randomUUID(), taskId: 'free-task', project: w.pipe, laneTypes: ['node'], size: 'normal', reason: 'r' }]);
    const seen = [];
    claimNext({ claimant: 'node-a', dispatchQueue: true, pipelineDirs: [w.pipe], env: w.env, now, readRemote: () => '', releaseClaims: (o) => { seen.push(o.instancesDir); return 0; } });
    assert.deepStrictEqual(seen, [path.join(__dirname, '..', 'instances')]);
  });
});

test('lanes folder unreadable: no lane-claimed entry is taken, the unclaimed entry is handed out, one line is logged', () => {
  withLaneFolder((w) => {
    const now = Date.now();
    laneWorld(w, now, 5 * 1000);
    const notDir = path.join(w.root, 'not-a-folder');
    fs.writeFileSync(notDir, 'x');
    const lines = [];
    const orig = process.stderr.write;
    process.stderr.write = (chunk, ...rest) => { lines.push(String(chunk)); return true; };
    let r;
    try {
      r = claimNext({ claimant: 'node-a', dispatchQueue: true, pipelineDirs: [w.pipe], env: w.env, now, readRemote: () => '', instancesDir: notDir });
    } finally { process.stderr.write = orig; }
    assert.ok(r);
    assert.strictEqual(r.task.id, 'free-task');
    assert.strictEqual(laneOf('lane-task'), 'worker-cloud2');
    assert.strictEqual(lines.length, 1);
    assert.match(lines[0], /lanes folder unreadable/);
  });
});
