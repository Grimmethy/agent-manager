'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { getNodeSettings, listNodeIds } = require('../src/node-config.js');

const EIGHT_KEYS = [
  'stampedOnly', 'dispatch', 'pipelineDirs', 'tokenFile',
  'nodeHost', 'nodeTokenPath', 'heartbeatTimeoutSec', 'heartbeatIntervalSec',
].sort();

function fixture(entries) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-config-'));
  const file = path.join(root, 'nodes-config.json');
  fs.writeFileSync(file, JSON.stringify({ nodes: entries }, null, 2) + '\n');
  return { NODES_CONFIG_FILE: file };
}

const NODE_A = {
  stampedOnly: true,
  dispatch: 'http://dispatch-a:3000',
  pipelineDirs: ['/pipeline/a'],
  tokenFile: '/tokens/node-a.token',
  nodeHost: 'node-a.local',
  nodeTokenPath: '/tokens/node-a.node-token',
  heartbeatTimeoutSec: 90,
  heartbeatIntervalSec: 5,
};
const NODE_B = {
  stampedOnly: false,
  dispatch: 'http://dispatch-b:3000',
  pipelineDirs: ['/pipeline/b', '/pipeline/b-secondary'],
  tokenFile: '/tokens/node-b.token',
  nodeHost: 'node-b.local',
  nodeTokenPath: '/tokens/node-b.node-token',
  heartbeatTimeoutSec: 120,
  heartbeatIntervalSec: 10,
};

test('a known id returns its eight settings with the fixture values', () => {
  const env = fixture({ 'node-a': NODE_A, 'node-b': NODE_B });
  const a = getNodeSettings('node-a', env);
  assert.deepEqual(Object.keys(a).sort(), EIGHT_KEYS);
  assert.deepEqual(a, NODE_A);

  const b = getNodeSettings('node-b', env);
  assert.deepEqual(b, NODE_B);
});

test('an unknown node id returns null', () => {
  const env = fixture({ 'node-a': NODE_A, 'node-b': NODE_B });
  assert.equal(getNodeSettings('unknown-id', env), null);
});

test('listNodeIds returns both fixture ids in fixture order', () => {
  const env = fixture({ 'node-a': NODE_A, 'node-b': NODE_B });
  assert.deepEqual(listNodeIds(env), ['node-a', 'node-b']);
});

test('with NODES_CONFIG_FILE unset the reader throws naming NODES_CONFIG_FILE', () => {
  const env = { ...process.env };
  delete env.NODES_CONFIG_FILE;
  assert.throws(
    () => getNodeSettings('node-a', env),
    (err) => err instanceof Error && err.message.includes('NODES_CONFIG_FILE'),
  );
});

for (const key of ['heartbeatTimeoutSec', 'heartbeatIntervalSec']) {
  test(`an entry with ${key} set to null throws naming the field and the node id`, () => {
    const env = fixture({ 'node-h': { ...NODE_A, [key]: null } });
    assert.throws(
      () => getNodeSettings('node-h', env),
      (err) => err instanceof Error && err.message.includes(`"${key}"`) && err.message.includes('node-h'),
    );
  });
}
