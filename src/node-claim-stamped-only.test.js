'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { claimNext } = require('./node-claim');
const { stampTaskForNode } = require('./node-stamp-task');

const NOW = Date.parse('2026-12-03T10:00:00Z');
function setup(stampedOnly) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claim-stamped-only-'));
  const pipe = path.join(root, 'pipe');
  const nodesDir = path.join(root, 'nodes');
  for (const d of [path.join(pipe, 'queue', 'pending'), path.join(pipe, 'queue', 'adhoc'), nodesDir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(nodesDir, 'nodes.json'), JSON.stringify({ grimm: { id: 'grimm' }, other: { id: 'other' } }));
  const env = { AGENT_MANAGER_NODES_DIR: nodesDir };
  if (stampedOnly !== undefined) env.AGENT_MANAGER_NODE_STAMPED_ONLY = stampedOnly;
  const write = (folder, id, secsAgo = 0) => {
    const file = path.join(pipe, 'queue', folder, `${id}.json`);
    fs.writeFileSync(file, JSON.stringify({ id, title: id, history: [] }));
    const t = NOW / 1000 - secsAgo;
    fs.utimesSync(file, t, t);
  };
  const stamp = (taskId, nodeId = 'grimm') => stampTaskForNode({ taskId, nodeId, pipelineDir: pipe, env, now: () => NOW, isDependencyMet: () => true });
  const claim = (claimant) => claimNext({ claimant, pipelineDirs: [pipe], env, readRemote: () => '' });
  return { root, write, stamp, claim, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('with the variable unset a node is offered the next ranked task whether or not it is stamped', () => {
  for (const value of [undefined, '', ' , ,']) {
    const w = setup(value);
    w.write('pending', 't-plain', 100);
    assert.equal(w.claim('grimm').task.id, 't-plain');
    w.cleanup();
  }
});

test('a node listed in AGENT_MANAGER_NODE_STAMPED_ONLY is offered only the tasks stamped for it, and null when there are none', () => {
  const w = setup('grimm');
  w.write('pending', 't-plain-older', 3600);
  w.write('pending', 't-plain-newer', 10);
  assert.equal(w.claim('grimm'), null);
  w.write('adhoc', 't-stamped', 5);
  w.stamp('t-stamped');
  const got = w.claim('grimm');
  assert.equal(got.task.id, 't-stamped');
  assert.equal(got.task.pinnedWorker, 'grimm');
  assert.equal(w.claim('grimm'), null, 'the stamped task is leased; the unstamped ones are still not offered');
  w.cleanup();
});

test('the list is comma separated with spaces allowed, and a node that is not listed is unaffected', () => {
  const w = setup(' other , grimm ');
  w.write('pending', 't-plain', 100);
  assert.equal(w.claim('grimm'), null);
  assert.equal(w.claim('other'), null);
  assert.equal(w.claim('third').task.id, 't-plain');
  w.cleanup();
});

test('a task stamped for another node is still not offered to a stamped-only node', () => {
  const w = setup('grimm');
  w.write('pending', 't-for-other', 100);
  w.stamp('t-for-other', 'other');
  assert.equal(w.claim('grimm'), null);
  assert.equal(w.claim('other').task.id, 't-for-other');
  w.cleanup();
});
