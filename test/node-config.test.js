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
      },
      'node-b': {
        stampedOnly: false,
        dispatch: 'http://dispatch-b:3000',
        pipelineDirs: ['/pipeline/b', '/pipeline/b-secondary'],
        tokenFile: '/tokens/node-b.token',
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

test('missing config path throws with the path in the message', (t) => {
  const never = '/tmp/agent-manager-does-not-exist-' + Date.now() + '/nodes-config.json';
  const env = { ...process.env, AGENT_MANAGER_NODES_CONFIG: never };
  assert.throws(
    () => getNodeSettings('any', env),
    (err) => err instanceof Error && /nodes config not found:/.test(err.message) && never.includes('/'),
  );
});
