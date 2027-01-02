'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { onboardNode } = require('./onboard-node.js');

test('writes the token file with mode 600 and registers the node record', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onboard-test-'));
  const nodesDir = path.join(tmpDir, 'nodes');
  const nodesFile = path.join(nodesDir, 'nodes.json');
  const nodesTokensFile = path.join(nodesDir, 'nodes-tokens.json');
  const configDir = path.join(tmpDir, 'config');
  const configFile = path.join(configDir, 'nodes-config.json');
  const tokenFile = path.join(tmpDir, 'token-file');

  // Create a nodes config with a test node
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      nodes: {
        grimm: {
          stampedOnly: false,
          dispatch: 'http://localhost:3000',
          pipelineDirs: ['/tmp/pipeline'],
          tokenFile,
          nodeHost: 'grimm.example',
          nodeTokenPath: '/tmp/node-token',
          heartbeatTimeoutSec: 120,
          heartbeatIntervalSec: 5,
          lanes: ['draft', 'review'],
        },
      },
    })
  );

  // Create an empty nodes registry
  fs.mkdirSync(nodesDir, { recursive: true });
  fs.writeFileSync(nodesFile, JSON.stringify({}));
  fs.writeFileSync(nodesTokensFile, JSON.stringify({}));

  const env = {
    ...process.env,
    NODES_CONFIG_FILE: configFile,
    AGENT_MANAGER_NODES_DIR: nodesDir,
  };

  // Use a fake clock and simulate a heartbeat arriving after 1 second
  let currentTime = 0;
  const fakeClock = () => currentTime;

  // Start the onboard process
  const onboardPromise = onboardNode({ nodeId: 'grimm', env, clock: fakeClock, timeoutSec: 10 });

  // Advance time to 1 second
  currentTime = 1000;

  // Simulate a heartbeat by directly calling recordHeartbeat
  const { recordHeartbeat } = require('../src/node-registry.js');
  recordHeartbeat({ id: 'grimm', state: 'up' }, env, currentTime);

  const result = await onboardPromise;

  // Check the result
  assert.equal(result.record.id, 'grimm');
  assert.ok(result.token, 'token should be returned');
  assert.ok(result.heartbeatAt, 'heartbeatAt should be set');

  // Check the token file mode
  const stats = fs.statSync(tokenFile);
  const mode = stats.mode & 0o777;
  assert.equal(mode, 0o600, `token file mode should be 0600, got ${mode.toString(8)}`);

  // Check the registry has the node
  const registry = JSON.parse(fs.readFileSync(nodesFile, 'utf8'));
  assert.ok(registry.grimm, 'node should be in registry');
  assert.equal(registry.grimm.id, 'grimm');
  assert.equal(registry.grimm.address, '');

  // Check the token is in the tokens file
  const tokens = JSON.parse(fs.readFileSync(nodesTokensFile, 'utf8'));
  assert.equal(tokens.grimm, result.token);

  // Cleanup
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('rejects when no heartbeat arrives before the timeout', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onboard-test-'));
  const nodesDir = path.join(tmpDir, 'nodes');
  const nodesFile = path.join(nodesDir, 'nodes.json');
  const nodesTokensFile = path.join(nodesDir, 'nodes-tokens.json');
  const configDir = path.join(tmpDir, 'config');
  const configFile = path.join(configDir, 'nodes-config.json');
  const tokenFile = path.join(tmpDir, 'token-file');

  // Create a nodes config with a test node
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      nodes: {
        grimm: {
          stampedOnly: false,
          dispatch: 'http://localhost:3000',
          pipelineDirs: ['/tmp/pipeline'],
          tokenFile,
          nodeHost: 'grimm.example',
          nodeTokenPath: '/tmp/node-token',
          heartbeatTimeoutSec: 120,
          heartbeatIntervalSec: 5,
          lanes: ['draft', 'review'],
        },
      },
    })
  );

  // Create an empty nodes registry
  fs.mkdirSync(nodesDir, { recursive: true });
  fs.writeFileSync(nodesFile, JSON.stringify({}));
  fs.writeFileSync(nodesTokensFile, JSON.stringify({}));

  const env = {
    ...process.env,
    NODES_CONFIG_FILE: configFile,
    AGENT_MANAGER_NODES_DIR: nodesDir,
  };

  // Use a fake clock that never advances
  const fakeClock = () => 0;

  await assert.rejects(
    onboardNode({ nodeId: 'grimm', env, clock: fakeClock, timeoutSec: 0 }),
    /no heartbeat from grimm within 0 seconds/
  );

  // Cleanup
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('resolves when the first heartbeat arrives before the timeout', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onboard-test-'));
  const nodesDir = path.join(tmpDir, 'nodes');
  const nodesFile = path.join(nodesDir, 'nodes.json');
  const nodesTokensFile = path.join(nodesDir, 'nodes-tokens.json');
  const configDir = path.join(tmpDir, 'config');
  const configFile = path.join(configDir, 'nodes-config.json');
  const tokenFile = path.join(tmpDir, 'token-file');

  // Create a nodes config with a test node
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      nodes: {
        grimm: {
          stampedOnly: false,
          dispatch: 'http://localhost:3000',
          pipelineDirs: ['/tmp/pipeline'],
          tokenFile,
          nodeHost: 'grimm.example',
          nodeTokenPath: '/tmp/node-token',
          heartbeatTimeoutSec: 120,
          heartbeatIntervalSec: 5,
          lanes: ['draft', 'review'],
        },
      },
    })
  );

  // Create an empty nodes registry
  fs.mkdirSync(nodesDir, { recursive: true });
  fs.writeFileSync(nodesFile, JSON.stringify({}));
  fs.writeFileSync(nodesTokensFile, JSON.stringify({}));

  const env = {
    ...process.env,
    NODES_CONFIG_FILE: configFile,
    AGENT_MANAGER_NODES_DIR: nodesDir,
  };

  // Use a fake clock and simulate a heartbeat arriving after 1 second
  let currentTime = 0;
  const fakeClock = () => currentTime;

  // Start the onboard process
  const onboardPromise = onboardNode({ nodeId: 'grimm', env, clock: fakeClock, timeoutSec: 10 });

  // Advance time to 1 second
  currentTime = 1000;

  // Simulate a heartbeat by directly calling recordHeartbeat
  const { recordHeartbeat } = require('../src/node-registry.js');
  recordHeartbeat({ id: 'grimm', state: 'up' }, env, currentTime);

  const result = await onboardPromise;

  assert.ok(result.heartbeatAt, 'heartbeatAt should be set');
  assert.ok(result.token, 'token should be returned');

  // Cleanup
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('CLI exits non-zero when the nodes config is not set', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onboard-test-'));
  const nodesDir = path.join(tmpDir, 'nodes');
  const nodesFile = path.join(nodesDir, 'nodes.json');
  const nodesTokensFile = path.join(nodesDir, 'nodes-tokens.json');
  const tokenFile = path.join(tmpDir, 'token-file');

  // Create an empty nodes registry
  fs.mkdirSync(nodesDir, { recursive: true });
  fs.writeFileSync(nodesFile, JSON.stringify({}));
  fs.writeFileSync(nodesTokensFile, JSON.stringify({}));

  const env = {
    ...process.env,
    AGENT_MANAGER_NODES_DIR: nodesDir,
    // NODES_CONFIG_FILE is intentionally unset
  };

  await assert.rejects(
    onboardNode({ nodeId: 'grimm', env }),
    /NODES_CONFIG_FILE is not set/
  );

  // Cleanup
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('CLI exits non-zero when the node id is not in the config', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onboard-test-'));
  const nodesDir = path.join(tmpDir, 'nodes');
  const nodesFile = path.join(nodesDir, 'nodes.json');
  const nodesTokensFile = path.join(nodesDir, 'nodes-tokens.json');
  const configDir = path.join(tmpDir, 'config');
  const configFile = path.join(configDir, 'nodes-config.json');
  const tokenFile = path.join(tmpDir, 'token-file');

  // Create a nodes config without the test node
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      nodes: {
        other: {
          stampedOnly: false,
          dispatch: 'http://localhost:3000',
          pipelineDirs: ['/tmp/pipeline'],
          tokenFile: '/tmp/other-token',
          nodeHost: 'other.example',
          nodeTokenPath: '/tmp/other-node-token',
          heartbeatTimeoutSec: 120,
          heartbeatIntervalSec: 5,
          lanes: ['draft'],
        },
      },
    })
  );

  // Create an empty nodes registry
  fs.mkdirSync(nodesDir, { recursive: true });
  fs.writeFileSync(nodesFile, JSON.stringify({}));
  fs.writeFileSync(nodesTokensFile, JSON.stringify({}));

  const env = {
    ...process.env,
    NODES_CONFIG_FILE: configFile,
    AGENT_MANAGER_NODES_DIR: nodesDir,
  };

  await assert.rejects(
    onboardNode({ nodeId: 'grimm', env }),
    /node "grimm" not found in config/
  );

  // Cleanup
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
