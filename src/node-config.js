'use strict';

// Per-node settings reader (multi-node plan, piece 1/6). Reads the JSON file named by
// NODES_CONFIG_FILE and returns the settings entry for a given node id. Token values never
// live here -- only the path to a token file.
//
// Config file shape (a top-level "nodes" map keyed by node id):
//   {
//     "nodes": {
//       "<node-id>": {
//         "stampedOnly": false,
//         "dispatch": "http://localhost:3000",
//         "pipelineDirs": ["/path/to/pipeline"],
//         "tokenFile": "/path/to/token-file",
//         "nodeHost": "host.example",
//         "nodeTokenPath": "/path/to/node-token",
//         "heartbeatTimeoutSec": 90,
//         "heartbeatIntervalSec": 5
//       }
//     }
//   }
//
// getNodeSettings(id) returns the eight settings fields, or null for an id that is not in
// the config. Other failures are hard and throw: NODES_CONFIG_FILE unset, the file missing or
// not valid JSON, the "nodes" map missing, or a required field missing or null on an entry.
// There is no default and no shared-token fallback.

const fs = require('fs');

const REQUIRED_FIELDS = ['stampedOnly', 'dispatch', 'pipelineDirs', 'tokenFile', 'heartbeatTimeoutSec', 'heartbeatIntervalSec'];

function readConfig(env = process.env) {
  const configPath = String(env.NODES_CONFIG_FILE || '').trim();
  if (!configPath) {
    throw new Error('NODES_CONFIG_FILE is not set');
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

function nodesMap(env) {
  const { config } = readConfig(env);
  const nodes = config && typeof config === 'object' && !Array.isArray(config) ? config.nodes : null;
  if (!nodes || typeof nodes !== 'object' || Array.isArray(nodes)) {
    throw new Error('nodes config has no "nodes" map');
  }
  return nodes;
}

function getNodeSettings(id, env = process.env) {
  if (typeof id !== 'string' || !id) {
    throw new Error('getNodeSettings: id must be a non-empty string');
  }
  const nodes = nodesMap(env);
  const entry = Object.prototype.hasOwnProperty.call(nodes, id) ? nodes[id] : undefined;
  if (entry === undefined) {
    return null;
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`node "${id}" entry is not an object`);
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
    heartbeatTimeoutSec: entry.heartbeatTimeoutSec,
    heartbeatIntervalSec: entry.heartbeatIntervalSec,
  };
}

function listNodeIds(env = process.env) {
  return Object.keys(nodesMap(env));
}

// The onboarding flow needs the node's lanes, which are not part of the eight-key settings contract.
// Returns the raw lanes value from the entry, or null when the id is not in the config.
function getNodeLanes(id, env = process.env) {
  if (typeof id !== 'string' || !id) {
    throw new Error('getNodeLanes: id must be a non-empty string');
  }
  const nodes = nodesMap(env);
  if (!Object.prototype.hasOwnProperty.call(nodes, id)) {
    return null;
  }
  const entry = nodes[id];
  return entry && typeof entry === 'object' ? entry.lanes : undefined;
}

module.exports = { getNodeSettings, listNodeIds, getNodeLanes };
