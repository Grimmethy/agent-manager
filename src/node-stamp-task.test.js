'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { stampTaskForNode, unstampTask } = require('./node-stamp-task');
const { claimNext } = require('./node-claim');
const { lendLease } = require('./lease-ledger');

const NOW = Date.parse('2026-12-03T10:00:00Z');
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-stamp-'));
  const pipe = path.join(root, 'pipe');
  const nodesDir = path.join(root, 'nodes');
  for (const d of [path.join(pipe, 'queue', 'pending'), path.join(pipe, 'queue', 'adhoc'), nodesDir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(nodesDir, 'nodes.json'), JSON.stringify({ grimm: { id: 'grimm' }, other: { id: 'other' } }));
  const env = { AGENT_MANAGER_NODES_DIR: nodesDir };
  const write = (folder, id, fields = {}, secsAgo = 0) => {
    const file = path.join(pipe, 'queue', folder, `${id}.json`);
    fs.writeFileSync(file, JSON.stringify({ id, title: id, history: [], ...fields }));
    const t = NOW / 1000 - secsAgo;
    fs.utimesSync(file, t, t);
    return file;
  };
  const args = (taskId, nodeId = 'grimm', extra = {}) => ({ taskId, nodeId, pipelineDir: pipe, env, now: () => NOW, isDependencyMet: () => true, ...extra });
  return { root, pipe, env, write, args, read: (f) => JSON.parse(fs.readFileSync(f, 'utf8')), cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('a pending or adhoc task is stamped for a registered node, with one history entry, written in place', () => {
  const w = setup();
  const pending = w.write('pending', 't-pending');
  const adhoc = w.write('adhoc', 't-adhoc');
  const r = stampTaskForNode(w.args('t-pending'));
  assert.deepEqual(r, { taskId: 't-pending', nodeId: 'grimm', folder: 'pending', stampedAt: '2026-12-03T10:00:00.000Z' });
  assert.equal(w.read(pending).pinnedWorker, 'grimm');
  assert.deepEqual(w.read(pending).history.map((h) => h.stage), ['operator-assigned']);
  assert.match(w.read(pending).history[0].detail, /stamped for node grimm/);
  assert.equal(stampTaskForNode(w.args('t-adhoc')).folder, 'adhoc');
  assert.equal(w.read(adhoc).pinnedWorker, 'grimm');
  assert.deepEqual(fs.readdirSync(path.join(w.pipe, 'queue', 'pending')), ['t-pending.json']);
  w.cleanup();
});

test('every refusal names its rule and writes nothing', () => {
  const w = setup();
  const files = {
    stamped: w.write('pending', 't-stamped', { pinnedWorker: 'worker-3090' }),
    leased: w.write('pending', 't-leased'),
    dep: w.write('pending', 't-dep', { dependsOn: ['t-unmerged'] }),
    plain: w.write('pending', 't-plain'),
  };
  lendLease('t-leased', 'other', { ttlMs: 3600000, now: NOW, env: w.env });
  const before = Object.fromEntries(Object.entries(files).map(([k, f]) => [k, fs.readFileSync(f, 'utf8')]));
  assert.throws(() => stampTaskForNode(w.args('t-plain', 'nobody')), /node 'nobody' is not registered/);
  assert.throws(() => stampTaskForNode(w.args('t-stamped')), /already pinned to worker-3090/);
  assert.throws(() => stampTaskForNode(w.args('t-leased')), /has a live lease/);
  assert.throws(() => stampTaskForNode(w.args('t-dep', 'grimm', { isDependencyMet: () => false })), /dependsOn t-unmerged is not merged yet/);
  assert.throws(() => stampTaskForNode(w.args('ghost')), /not in queue\/pending or queue\/adhoc/);
  assert.throws(() => stampTaskForNode(w.args('../evil')), /is not a task id/);
  for (const [k, f] of Object.entries(files)) assert.equal(fs.readFileSync(f, 'utf8'), before[k], `${k} unchanged`);
  w.cleanup();
});

test('an expired lease does not block a stamp', () => {
  const w = setup();
  w.write('pending', 't-old');
  lendLease('t-old', 'other', { ttlMs: 1000, now: NOW - 7200000, env: w.env });
  assert.equal(stampTaskForNode(w.args('t-old')).taskId, 't-old');
  w.cleanup();
});

test('unstamp removes only a stamp equal to the node, on a task still unleased', () => {
  const w = setup();
  const f = w.write('pending', 't-a');
  stampTaskForNode(w.args('t-a'));
  assert.throws(() => unstampTask(w.args('t-a', 'other')), /is not stamped for node other/);
  assert.equal(w.read(f).pinnedWorker, 'grimm');
  lendLease('t-a', 'grimm', { ttlMs: 3600000, now: NOW, env: w.env });
  assert.throws(() => unstampTask(w.args('t-a')), /has a live lease: the node already claimed it/);
  assert.equal(w.read(f).pinnedWorker, 'grimm');
  const g = w.write('pending', 't-b');
  stampTaskForNode(w.args('t-b'));
  assert.deepEqual(unstampTask(w.args('t-b')), { taskId: 't-b', nodeId: 'grimm', unstamped: true });
  assert.equal(w.read(g).pinnedWorker, undefined);
  assert.match(w.read(g).history.at(-1).detail, /unstamped from node grimm/);
  w.cleanup();
});

test('claimNext hands the stamped task to its node before an older unstamped one, and to no other node', () => {
  const w = setup();
  w.write('pending', 't-older', {}, 3600);
  w.write('pending', 't-stamped', {}, 10);
  stampTaskForNode(w.args('t-stamped'));
  const grimm = claimNext({ claimant: 'grimm', pipelineDirs: [w.pipe], env: w.env, readRemote: () => '' });
  assert.equal(grimm.task.id, 't-stamped');
  assert.equal(grimm.task.pinnedWorker, 'grimm');
  const other = claimNext({ claimant: 'other', pipelineDirs: [w.pipe], env: w.env, readRemote: () => '' });
  assert.equal(other.task.id, 't-older');
  w.cleanup();
});

test('a stamped task in queue/adhoc is handed out before an older unstamped task in queue/pending', () => {
  const w = setup();
  w.write('pending', 't-older-pending', {}, 7200);
  w.write('adhoc', 't-stamped-adhoc', {}, 5);
  stampTaskForNode(w.args('t-stamped-adhoc'));
  assert.equal(claimNext({ claimant: 'grimm', pipelineDirs: [w.pipe], env: w.env, readRemote: () => '' }).task.id, 't-stamped-adhoc');
  w.cleanup();
});

test('a node that is not the stamped one never gets the stamped task, even when it is the only task', () => {
  const w = setup();
  w.write('pending', 't-only', {}, 10);
  stampTaskForNode(w.args('t-only'));
  assert.equal(claimNext({ claimant: 'other', pipelineDirs: [w.pipe], env: w.env, readRemote: () => '' }), null);
  w.cleanup();
});

test('the CLI stamps and unstamps, prints one JSON line, and exits 1 with the error on a refusal', () => {
  const w = setup();
  w.write('pending', 't-cli');
  const run = (...a) => spawnSync(process.execPath, [path.join(__dirname, 'node-stamp-task.js'), ...a, '--pipeline-dir', w.pipe], { encoding: 'utf8', env: { ...process.env, ...w.env } });
  const ok = run('t-cli', 'grimm');
  assert.equal(ok.status, 0);
  assert.equal(JSON.parse(ok.stdout).nodeId, 'grimm');
  const again = run('t-cli', 'grimm');
  assert.equal(again.status, 1);
  assert.match(JSON.parse(again.stdout).error, /already pinned to grimm/);
  assert.equal(JSON.parse(run('unstamp', 't-cli', 'grimm').stdout).unstamped, true);
  w.cleanup();
});

test('the source moves nothing and has no timer, no network and no git', () => {
  const src = fs.readFileSync(path.join(__dirname, 'node-stamp-task.js'), 'utf8');
  assert.doesNotMatch(src, /setInterval|setTimeout\(|child_process|require\('http|unlinkSync/);
});
