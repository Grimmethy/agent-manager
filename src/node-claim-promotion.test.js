'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// claimNext triggers the leased-adhoc promotion once per call (HUB0858 2/4). Run: node --test src/node-claim-promotion.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { claimNext } = require('./node-claim.js');

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-claim-promo-'));
  const pipe = path.join(root, 'pipe');
  const pending = path.join(pipe, 'queue', 'pending');
  const adhoc = path.join(pipe, 'queue', 'adhoc');
  fs.mkdirSync(pending, { recursive: true });
  fs.mkdirSync(adhoc, { recursive: true });
  const nodesDir = path.join(root, 'nodes');
  fs.mkdirSync(nodesDir, { recursive: true });
  const env = { AGENT_MANAGER_NODE_ID: 'wok', AGENT_MANAGER_NODES_DIR: nodesDir, AGENT_MANAGER_NODE_FILTERED_DIRS: pipe };
  return { pipe, pending, adhoc, env };
}

function writeTask(dir, id) {
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, title: id, source: 'manual', domain: 'adhoc' }));
}

const call = (s, extra = {}) => claimNext({ claimant: 'wok', pipelineDirs: [s.pipe], env: s.env, now: Date.now(), skipped: [], readRemote: () => '', ...extra });

test('one claimNext call promotes once, and a task promoted in that call can be claimed in it', () => {
  const s = setup();
  writeTask(s.adhoc, 'wait-task');
  const calls = [];
  const promote = (dir, node) => {
    calls.push([dir, node]);
    fs.renameSync(path.join(s.adhoc, 'wait-task.json'), path.join(s.pending, 'wait-task.json'));
    return 1;
  };
  const result = call(s, { promote });
  assert.deepEqual(calls, [[s.pipe, 'wok']]);
  assert.equal(result.task.id, 'wait-task');
});

test('a promotion that throws does not change or fail the claim', () => {
  const s = setup();
  writeTask(s.pending, 'plain-task');
  const warn = console.warn;
  console.warn = () => {};
  let result;
  try {
    result = call(s, { promote: () => { throw new Error('boom'); } });
  } finally {
    console.warn = warn;
  }
  assert.equal(result.task.id, 'plain-task');
});

test('with nothing to promote the result is the same as with promotion off', () => {
  const a = setup();
  const b = setup();
  writeTask(a.pending, 'plain-task');
  writeTask(b.pending, 'plain-task');
  const withPromotion = call(a);
  const without = call(b, { promote: () => 0 });
  assert.equal(withPromotion.task.id, without.task.id);
  assert.deepEqual(withPromotion.skipped, without.skipped);
  assert.equal(withPromotion.heldSkips, without.heldSkips);
});
