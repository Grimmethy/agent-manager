'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { getNodeSettings } = require('../src/node-config.js');

function writeNodesConfig(root, body) {
  const file = path.join(root, 'nodes-config.json');
  fs.writeFileSync(file, JSON.stringify(body, null, 2) + '\n');
  return file;
}

test('two nodes resolve independently with their own settings', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-config-'));
  const configPath = writeNodesConfig(root, {
    nodes: {
      'node-a': {
        stampedOnly: true,
        dispatch: 'http://dispatch-a:3000',
        pipelineDirs: ['/pipeline/a'],
        tokenFile: '/tokens/node-a.token',
        heartbeatTimeoutSec: 90,
        heartbeatIntervalSec: 5,
      },
      'node-b': {
        stampedOnly: false,
        dispatch: 'http://dispatch-b:3000',
        pipelineDirs: ['/pipeline/b', '/pipeline/b-secondary'],
        tokenFile: '/tokens/node-b.token',
        heartbeatTimeoutSec: 90,
        heartbeatIntervalSec: 5,
      },
    },
  });

  const envA = { ...process.env, AGENT_MANAGER_NODES_CONFIG: configPath };
  const envB = { ...process.env, AGENT_MANAGER_NODES_CONFIG: configPath };

  const settingsA = getNodeSettings('node-a', envA);
  const settingsB = getNodeSettings('node-b', envB);

  assert.equal(settingsA.stampedOnly, true);
  assert.equal(settingsA.dispatch, 'http://dispatch-a:3000');
  assert.deepEqual(settingsA.pipelineDirs, ['/pipeline/a']);
  assert.equal(settingsA.tokenFile, '/tokens/node-a.token');

  assert.equal(settingsB.stampedOnly, false);
  assert.equal(settingsB.dispatch, 'http://dispatch-b:3000');
  assert.deepEqual(settingsB.pipelineDirs, ['/pipeline/b', '/pipeline/b-secondary']);
  assert.equal(settingsB.tokenFile, '/tokens/node-b.token');
});

test('unknown node id throws with the id in the message', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-config-'));
  const configPath = writeNodesConfig(root, {
    nodes: {
      'known': {
        stampedOnly: false,
        dispatch: 'http://dispatch:3000',
        pipelineDirs: ['/pipeline'],
        tokenFile: '/tokens/known.token',
      },
    },
  });

  const env = { ...process.env, AGENT_MANAGER_NODES_CONFIG: configPath };
  assert.throws(
    () => getNodeSettings('unknown-id', env),
    (err) => err instanceof Error && /unknown node id/.test(err.message) && /unknown-id/.test(err.message),
  );
});

test('exposes the contract fields including the heartbeat keys', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-config-'));
  const configPath = writeNodesConfig(root, {
    nodes: {
      'node-c': {
        stampedOnly: false,
        dispatch: 'http://dispatch-c:3000',
        pipelineDirs: ['/pipeline/c'],
        tokenFile: '/tokens/node-c.token',
        nodeHost: 'node-c.local',
        nodeTokenPath: '/tokens/node-c.node-token',
        lanes: ['review', 'drafting'],
        heartbeatTimeoutSec: 90,
        heartbeatIntervalSec: 5,
      },
      'node-d': {
        stampedOnly: false,
        dispatch: 'http://dispatch-d:3000',
        pipelineDirs: ['/pipeline/d'],
        tokenFile: '/tokens/node-d.token',
        nodeHost: 'node-d.local',
        nodeTokenPath: '/tokens/node-d.node-token',
        lanes: ['review'],
        heartbeatTimeoutSec: 120,
        heartbeatIntervalSec: 10,
      },
    },
  });

  const env = { ...process.env, AGENT_MANAGER_NODES_CONFIG: configPath };

  const c = getNodeSettings('node-c', env);
  assert.equal(c.nodeHost, 'node-c.local');
  assert.equal(c.nodeTokenPath, '/tokens/node-c.node-token');
  assert.deepEqual(c.lanes, ['review', 'drafting']);
  assert.equal(c.tokenFile, '/tokens/node-c.token');
  assert.equal(c.heartbeatTimeoutSec, 90);
  assert.equal(c.heartbeatIntervalSec, 5);
  assert.equal(c.stampedOnly, false);
  assert.equal(c.dispatch, 'http://dispatch-c:3000');
  assert.deepEqual(c.pipelineDirs, ['/pipeline/c']);

  const d = getNodeSettings('node-d', env);
  assert.equal(d.nodeHost, 'node-d.local');
  assert.equal(d.heartbeatTimeoutSec, 120);
  assert.equal(d.heartbeatIntervalSec, 10);
});

function nodeWithoutKey(omitKey) {
  const entry = {
    stampedOnly: false,
    dispatch: 'http://dispatch-h:3000',
    pipelineDirs: ['/pipeline/h'],
    tokenFile: '/tokens/node-h.token',
    heartbeatTimeoutSec: 90,
    heartbeatIntervalSec: 5,
  };
  delete entry[omitKey];
  return entry;
}

for (const key of ['heartbeatTimeoutSec', 'heartbeatIntervalSec']) {
  test(`entry missing ${key} throws naming the field and the node id`, (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-config-'));
    const configPath = writeNodesConfig(root, { nodes: { 'node-h': nodeWithoutKey(key) } });
    const env = { ...process.env, AGENT_MANAGER_NODES_CONFIG: configPath };
    assert.throws(
      () => getNodeSettings('node-h', env),
      (err) => err instanceof Error && err.message.includes(`"${key}"`) && err.message.includes('node-h'),
    );
  });
}

for (const key of ['heartbeatTimeoutSec', 'heartbeatIntervalSec']) {
  test(`entry with ${key} set to null throws naming the field and the node id`, (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-config-'));
    const entry = nodeWithoutKey(key);
    entry[key] = null;
    const configPath = writeNodesConfig(root, { nodes: { 'node-h': entry } });
    const env = { ...process.env, AGENT_MANAGER_NODES_CONFIG: configPath };
    assert.throws(
      () => getNodeSettings('node-h', env),
      (err) => err instanceof Error && err.message.includes(`"${key}"`) && err.message.includes('node-h'),
    );
  });
}

test('missing config path throws with the path in the message', (t) => {
  const never = '/tmp/agent-manager-does-not-exist-' + Date.now() + '/nodes-config.json';
  const env = { ...process.env, AGENT_MANAGER_NODES_CONFIG: never };
  assert.throws(
    () => getNodeSettings('any', env),
    (err) => err instanceof Error && /nodes config not found:/.test(err.message) && never.includes('/'),
  );
});
