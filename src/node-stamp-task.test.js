'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { stampTaskForNode, unstampTask } = require('./node-stamp-task');
const { claimNext } = require('./node-claim');
const { lendLease, returnLease } = require('./lease-ledger');

const NOW = Date.parse('2026-12-03T10:00:00Z');
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-stamp-'));
  const pipe = path.join(root, 'pipe');
  const nodesDir = path.join(root, 'nodes');
  for (const d of [path.join(pipe, 'queue', 'pending'), path.join(pipe, 'queue', 'adhoc'), nodesDir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(nodesDir, 'nodes.json'), JSON.stringify({ grimm: { id: 'grimm', pullState: 'up' }, other: { id: 'other' }, stuck: { id: 'stuck', pullState: 'gave-up', pullSince: '2026-12-03T09:00:00.000Z', pullReason: 'fetch failed 5 times' } }));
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

// Escalation lanes (owner 2026-12-09): a carry sent to a node carries its model in the same write as the stamp, and the claim hands it over.
test('a stamp with a carryModel writes both in one record, the claim hands the model to the node, and unstamp takes both back', () => {
  const w = setup();
  const f = w.write('pending', 't-carry');
  assert.deepEqual(stampTaskForNode(w.args('t-carry', 'grimm', { carryModel: 'claude-sonnet-5-5' })), { taskId: 't-carry', nodeId: 'grimm', folder: 'pending', stampedAt: '2026-12-03T10:00:00.000Z', carryModel: 'claude-sonnet-5-5' });
  assert.equal(w.read(f).pinnedWorker, 'grimm');
  assert.equal(w.read(f).carryModel, 'claude-sonnet-5-5');
  assert.match(w.read(f).history.at(-1).detail, /a carry on claude-sonnet-5-5/);
  const claimed = claimNext({ claimant: 'grimm', pipelineDirs: [w.pipe], env: w.env, readRemote: () => '' });
  assert.equal(claimed.task.carryModel, 'claude-sonnet-5-5');
  const g = w.write('pending', 't-back');
  stampTaskForNode(w.args('t-back', 'grimm', { carryModel: 'claude-opus-5-5' }));
  unstampTask(w.args('t-back'));
  assert.equal(w.read(g).pinnedWorker, undefined);
  assert.equal('carryModel' in w.read(g), false);
  assert.match(w.read(g).history.at(-1).detail, /carry on claude-opus-5-5 taken back/);
  w.cleanup();
});

test('a bad carryModel is refused and nothing is written; a plain stamp writes no carryModel; the CLI takes --carry-model', () => {
  const w = setup();
  const f = w.write('pending', 't-x');
  const before = fs.readFileSync(f, 'utf8');
  for (const bad of ['x; rm -rf /', '', 42, 'a b']) assert.throws(() => stampTaskForNode(w.args('t-x', 'grimm', { carryModel: bad })), /is not a model name/);
  assert.equal(fs.readFileSync(f, 'utf8'), before);
  stampTaskForNode(w.args('t-x'));
  assert.equal('carryModel' in w.read(f), false);
  w.write('pending', 't-cli2');
  const r = spawnSync(process.execPath, [path.join(__dirname, 'node-stamp-task.js'), 't-cli2', 'grimm', '--pipeline-dir', w.pipe, '--carry-model', 'claude-sonnet-5-5'], { encoding: 'utf8', env: { ...process.env, ...w.env } });
  assert.equal(r.status, 0, r.stdout);
  assert.equal(JSON.parse(r.stdout).carryModel, 'claude-sonnet-5-5');
  assert.equal(w.read(path.join(w.pipe, 'queue', 'pending', 't-cli2.json')).carryModel, 'claude-sonnet-5-5');
  w.cleanup();
});

test('a question cannot be stamped for a node', () => {
  const w = setup();
  try {
    const file = w.write('pending', 'question-q-1', { source: 'role_question' });
    assert.throws(() => stampTaskForNode(w.args('question-q-1')), /is a question/);
    assert.equal(w.read(file).pinnedWorker, undefined);
  } finally { w.cleanup(); }
});

test('a node whose pull has given up is refused a stamp, the error names the node, since and reason, and nothing is written', () => {
  const w = setup();
  const f = w.write('pending', 't-stuck');
  const before = fs.readFileSync(f, 'utf8');
  assert.throws(() => stampTaskForNode(w.args('t-stuck', 'stuck')), (e) => /node 'stuck'/.test(e.message) && /2026-12-03T09:00:00.000Z/.test(e.message) && /fetch failed 5 times/.test(e.message));
  assert.equal(fs.readFileSync(f, 'utf8'), before);
  w.cleanup();
});

test('a lease whose expiry is exactly now does not block a stamp', () => {
  const w = setup();
  w.write('pending', 't-edge');
  lendLease('t-edge', 'other', { ttlMs: 60000, now: NOW - 60000, env: w.env });
  assert.equal(stampTaskForNode(w.args('t-edge')).taskId, 't-edge');
  w.cleanup();
});

test('a returned lease does not block a stamp, but a lent one still does', () => {
  const w = setup();
  w.write('pending', 't-returned');
  lendLease('t-returned', 'other', { ttlMs: 3600000, now: NOW, env: w.env });
  assert.equal(returnLease('t-returned', { now: NOW, env: w.env }).state, 'returned');
  assert.equal(stampTaskForNode(w.args('t-returned')).taskId, 't-returned');
  w.write('pending', 't-lent');
  lendLease('t-lent', 'other', { ttlMs: 3600000, now: NOW, env: w.env });
  assert.throws(() => stampTaskForNode(w.args('t-lent')), /has a live lease/);
  w.cleanup();
});

test('an invalid carryModel is refused and writes nothing', () => {
  const w = setup();
  const f = w.write('pending', 't-model');
  const before = fs.readFileSync(f, 'utf8');
  assert.throws(() => stampTaskForNode(w.args('t-model', 'grimm', { carryModel: 'bad model!' })), /is not a model name/);
  assert.equal(fs.readFileSync(f, 'utf8'), before);
  w.cleanup();
});

test('unstamp refuses a stamp that belongs to another node and writes nothing', () => {
  const w = setup();
  const f = w.write('pending', 't-other', { pinnedWorker: 'other' });
  const before = fs.readFileSync(f, 'utf8');
  assert.throws(() => unstampTask(w.args('t-other', 'grimm')), /is not stamped for node grimm/);
  assert.equal(fs.readFileSync(f, 'utf8'), before);
  w.cleanup();
});

test('input refusals name their rule and write nothing', () => {
  const w = setup();
  const f = w.write('pending', 't-input');
  const before = fs.readFileSync(f, 'utf8');
  assert.throws(() => stampTaskForNode(w.args('')), /is not a task id/);
  assert.throws(() => stampTaskForNode(w.args('t-input', 42)), /a node id is required/);
  assert.throws(() => stampTaskForNode(w.args('t-input', 'grimm', { pipelineDir: '' })), /a pipeline dir is required/);
  assert.equal(fs.readFileSync(f, 'utf8'), before);
  w.cleanup();
});

test('an unreadable task file is refused and left unchanged', () => {
  const w = setup();
  const f = path.join(w.pipe, 'queue', 'pending', 't-bad.json');
  fs.writeFileSync(f, 'not json');
  assert.throws(() => stampTaskForNode(w.args('t-bad')), /is not readable JSON/);
  assert.equal(fs.readFileSync(f, 'utf8'), 'not json');
  w.cleanup();
});

test('a node with an unknown pull state is stamped as today, and the result carries a warning', () => {
  const w = setup();
  const f = w.write('pending', 't-unknown-pull');
  const r = stampTaskForNode(w.args('t-unknown-pull', 'other'));
  assert.equal(r.nodeId, 'other');
  assert.equal(typeof r.warning, 'string');
  assert.match(r.warning, /pull state is unknown/);
  assert.equal(w.read(f).pinnedWorker, 'other');
  w.cleanup();
});
