'use strict';

// Per-node settings reader (multi-node plan, piece 1/6). Reads the JSON file named by
// AGENT_MANAGER_NODES_CONFIG and returns the {stampedOnly, dispatch, pipelineDirs, tokenFile}
// entry for a given node id. Token values never live here -- only the path to a token file.
//
// Config file shape:
//   {
//     "nodes": {
//       "<node-id>": {
//         "stampedOnly": false,
//         "dispatch": "http://localhost:3000",
//         "pipelineDirs": ["/path/to/pipeline"],
//         "tokenFile": "/path/to/token-file",
//         "heartbeatTimeoutSec": 90,
//         "heartbeatIntervalSec": 5
//       }
//     }
//   }
//
// Failures are hard: a missing env var, a missing file, a missing node, or a missing field
// all throw. There is no default and no shared-token fallback.

const fs = require('fs');

const REQUIRED_FIELDS = ['stampedOnly', 'dispatch', 'pipelineDirs', 'tokenFile', 'heartbeatTimeoutSec', 'heartbeatIntervalSec'];

function readConfig(env = process.env) {
  const configPath = String(env.AGENT_MANAGER_NODES_CONFIG || '').trim();
  if (!configPath) {
    throw new Error('AGENT_MANAGER_NODES_CONFIG is not set');
  }
  if (!fs.existsSync(configPath)) {
    throw new Error(`nodes config not found: ${configPath}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (e) {
    throw new Error(`invalid nodes config JSON ${configPath}: ${e.message}`);
  }
  return { config: parsed, configPath };
}

function getNodeSettings(id, env = process.env) {
  if (typeof id !== 'string' || !id) {
    throw new Error('getNodeSettings: id must be a non-empty string');
  }
  const { config } = readConfig(env);
  const nodes = config && typeof config === 'object' && !Array.isArray(config) ? config.nodes : null;
  if (!nodes || typeof nodes !== 'object' || Array.isArray(nodes)) {
    throw new Error(`nodes config has no "nodes" map: ${id}`);
  }
  const entry = nodes[id];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`unknown node id: ${id}`);
  }
  for (const field of REQUIRED_FIELDS) {
    if (!(field in entry) || entry[field] === undefined || entry[field] === null) {
      throw new Error(`missing field "${field}" for node "${id}"`);
    }
  }
  return {
    stampedOnly: entry.stampedOnly,
    dispatch: entry.dispatch,
    pipelineDirs: entry.pipelineDirs,
    tokenFile: entry.tokenFile,
    nodeHost: entry.nodeHost,
    nodeTokenPath: entry.nodeTokenPath,
    lanes: entry.lanes,
    heartbeatTimeoutSec: entry.heartbeatTimeoutSec,
    heartbeatIntervalSec: entry.heartbeatIntervalSec,
  };
}

module.exports = { getNodeSettings };
