'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { isNodeWorker, draftDestination, main } = require('./node-outbox.js');

const SCRIPT = path.join(__dirname, 'node-outbox.js');

test('isNodeWorker is true only for a non-empty node id that is not wok', () => {
  assert.equal(isNodeWorker({ AGENT_MANAGER_NODE_ID: 'grimm' }), true);
  assert.equal(isNodeWorker({ AGENT_MANAGER_NODE_ID: '  grimm  ' }), true);
  assert.equal(isNodeWorker({ AGENT_MANAGER_NODE_ID: 'wok' }), false);
  assert.equal(isNodeWorker({ AGENT_MANAGER_NODE_ID: ' wok ' }), false);
  assert.equal(isNodeWorker({ AGENT_MANAGER_NODE_ID: '' }), false);
  assert.equal(isNodeWorker({ AGENT_MANAGER_NODE_ID: '   ' }), false);
  assert.equal(isNodeWorker({}), false);
});

test('isNodeWorker reads the process environment when no environment is given', () => {
  const saved = process.env.AGENT_MANAGER_NODE_ID;
  try {
    process.env.AGENT_MANAGER_NODE_ID = 'grimm';
    assert.equal(isNodeWorker(), true);
    delete process.env.AGENT_MANAGER_NODE_ID;
    assert.equal(isNodeWorker(), false);
  } finally {
    if (saved === undefined) delete process.env.AGENT_MANAGER_NODE_ID; else process.env.AGENT_MANAGER_NODE_ID = saved;
  }
});

test('draftDestination is node-review only on a node with the switch shadow or on; every other case is node-outbox', () => {
  const workers = [{ AGENT_MANAGER_NODE_ID: 'grimm' }, { AGENT_MANAGER_NODE_ID: 'wok' }, {}];
  const switches = [undefined, '', 'off', 'shadow', 'on', 'maybe'];
  for (const worker of workers) {
    for (const sw of switches) {
      const env = { ...worker };
      if (sw !== undefined) env.AGENT_MANAGER_NODE_REVIEWS = sw;
      const onNodeWithReviews = isNodeWorker(env) && (sw === 'shadow' || sw === 'on');
      const want = onNodeWithReviews ? 'node-review' : 'node-outbox';
      assert.equal(draftDestination(env), want, JSON.stringify(env));
    }
  }
});

test('draftDestination on a node with shadow and on gives node-review, and a wok worker never does', () => {
  assert.equal(draftDestination({ AGENT_MANAGER_NODE_ID: 'grimm', AGENT_MANAGER_NODE_REVIEWS: 'shadow' }), 'node-review');
  assert.equal(draftDestination({ AGENT_MANAGER_NODE_ID: 'grimm', AGENT_MANAGER_NODE_REVIEWS: 'on' }), 'node-review');
  assert.equal(draftDestination({ AGENT_MANAGER_NODE_ID: 'wok', AGENT_MANAGER_NODE_REVIEWS: 'on' }), 'node-outbox');
  assert.equal(draftDestination({ AGENT_MANAGER_NODE_REVIEWS: 'on' }), 'node-outbox');
});

test('main answers 0 on a node, 1 on wok, and 2 with a usage line for anything else', () => {
  const lines = [];
  const err = { write: (t) => lines.push(t) };
  const out = { write: () => {} };
  assert.equal(main(['is-node'], { AGENT_MANAGER_NODE_ID: 'grimm' }, err, out), 0);
  assert.equal(main(['is-node'], {}, err, out), 1);
  assert.deepEqual(lines, []);
  for (const argv of [[], ['other'], ['is-node', 'extra'], ['IS-NODE']]) assert.equal(main(argv, { AGENT_MANAGER_NODE_ID: 'grimm' }, err, out), 2, JSON.stringify(argv));
  assert.equal(lines.length, 4);
  assert.match(lines[0], /^usage: node src\/node-outbox\.js is-node\|draft-dest\n$/);
});

test('main draft-dest writes the destination to out and exits 0', () => {
  const out = [];
  const err = { write: () => assert.fail('no error output expected') };
  const sink = { write: (t) => out.push(t) };
  assert.equal(main(['draft-dest'], { AGENT_MANAGER_NODE_ID: 'grimm', AGENT_MANAGER_NODE_REVIEWS: 'shadow' }, err, sink), 0);
  assert.equal(main(['draft-dest'], { AGENT_MANAGER_NODE_ID: 'grimm' }, err, sink), 0);
  assert.deepEqual(out, ['node-review\n', 'node-outbox\n']);
});

test('the command line exits 0 on a node, 1 on wok and 2 on bad arguments, and draft-dest prints the destination', () => {
  const run = (args, env) => spawnSync(process.execPath, [SCRIPT, ...args], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', timeout: 20000 });
  assert.equal(run(['is-node'], { AGENT_MANAGER_NODE_ID: 'grimm' }).status, 0);
  assert.equal(run(['is-node'], { AGENT_MANAGER_NODE_ID: 'wok' }).status, 1);
  assert.equal(run(['is-node'], {}).status, 1);
  const bad = run([], { AGENT_MANAGER_NODE_ID: 'grimm' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /usage/);
  assert.equal(bad.stdout, '');
  const onNode = run(['draft-dest'], { AGENT_MANAGER_NODE_ID: 'grimm', AGENT_MANAGER_NODE_REVIEWS: 'shadow' });
  assert.equal(onNode.status, 0);
  assert.equal(onNode.stdout, 'node-review\n');
  const onPrimary = run(['draft-dest'], { AGENT_MANAGER_NODE_ID: 'wok', AGENT_MANAGER_NODE_REVIEWS: 'shadow' });
  assert.equal(onPrimary.stdout, 'node-outbox\n');
});
