#!/usr/bin/env node
'use strict';

// Wok-side onboarding command (step 1 of 2). Registers a node on wok's registry,
// writes the token file with mode 600, and waits for the first heartbeat from the node
// with a timeout.
//
// This is the first step in a chain of 2. It is merged into main on its own before the
// later ones start, so main must work with this step alone. An existing function keeps
// its arguments and behaviour until the step that changes its callers.
//
// Step 2 of 2 names scripts/onboard-node.js and comes after this one, so this step has
// no caller yet.
//
// Settings (environment):
//   NODES_CONFIG_FILE  path to the nodes config JSON (required)
//
// Usage:
//   node scripts/onboard-node.js <node-id>
//
// Exit codes:
//   0  success (node registered, token written, heartbeat received)
//   1  failure (registration error, token write error, or timeout)
//   2  usage error (missing NODES_CONFIG_FILE or unknown node id)

const fs = require('fs');
const path = require('path');
const { getNodeSettings } = require('../src/node-config.js');
const { registerNode, subscribeHeartbeat } = require('../src/node-registry.js');

function onboardNode({ nodeId, env = process.env, clock = Date.now, timeoutSec = 120 } = {}) {
  if (typeof nodeId !== 'string' || !nodeId) {
    return Promise.reject(new Error('onboardNode: nodeId must be a non-empty string'));
  }

  const configPath = String(env.NODES_CONFIG_FILE || '').trim();
  if (!configPath) {
    return Promise.reject(new Error('onboard-node: NODES_CONFIG_FILE is not set'));
  }

  // Look up the node in the config
  let settings;
  try {
    settings = getNodeSettings(nodeId, env);
  } catch (e) {
    return Promise.reject(new Error(`onboard-node: ${e.message}`));
  }
  if (settings === null) {
    return Promise.reject(new Error(`onboard-node: node "${nodeId}" not found in config`));
  }

  // Register the node with the registry (creates a new token)
  let record;
  let token;
  try {
    const result = registerNode({ id: nodeId }, env);
    record = result.record;
    token = result.token;
  } catch (e) {
    return Promise.reject(new Error(`onboard-node: registration failed: ${e.message}`));
  }

  // Write the token file with mode 600
  const tokenFile = settings.tokenFile;
  try {
    const dir = path.dirname(tokenFile);
    if (dir && dir !== '.') {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(tokenFile, token, { mode: 0o600 });
    // Ensure mode is exactly 0600 even if the file already existed
    fs.chmodSync(tokenFile, 0o600);
  } catch (e) {
    return Promise.reject(new Error(`onboard-node: could not write token file ${tokenFile}: ${e.message}`));
  }

  // Wait for the first heartbeat using a trigger-based approach (not polling)
  return new Promise((resolve, reject) => {
    const timeoutMs = timeoutSec * 1000;
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new Error(`onboard-node: no heartbeat from ${nodeId} within ${timeoutSec} seconds`));
    }, timeoutMs);

    const unsubscribe = subscribeHeartbeat((id, at) => {
      if (id === nodeId) {
        clearTimeout(timer);
        unsubscribe();
        resolve({ record, token, heartbeatAt: at });
      }
    });
  });
}

// CLI entry point
if (require.main === module) {
  const nodeId = process.argv.slice(2)[0];
  if (!nodeId) {
    process.stderr.write('usage: node scripts/onboard-node.js <node-id>\n');
    process.exit(2);
  }
  onboardNode({ nodeId }).then(
    (result) => {
      console.log(JSON.stringify(result, null, 2));
      process.exit(0);
    },
    (e) => {
      process.stderr.write(`onboard-node: ${e.message}\n`);
      process.exit(1);
    }
  );
}

module.exports = { onboardNode };
