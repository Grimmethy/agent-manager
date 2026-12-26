'use strict';

// Which repos each node still has to refresh its clean copy of: the list written after each publish (src/wiki-index/on-merge.js runOnMerge).
// One JSON file in the state folder: { <node id>: [<repo name>, ...] }, sorted, no duplicates. Node ids come from the node registry
// (src/node-registry.js loadNodes). Nothing here reads GitHub or runs a refresh.

const path = require('path');
const state = require('./state.js');
const { loadNodes } = require('../node-registry.js');

const pendingFile = (env = process.env) => path.join(state.stateDir(env), 'node-refresh-pending.json');

// -> the repo names pending on `node`, sorted.
function pendingFor(node, env = process.env) {
  const store = state.readJson(pendingFile(env), {});
  return [...(store[node] || [])];
}

// Marks `repo` pending on every node in the registry. Idempotent. Throws when the pending file cannot be read or parsed; the file is then left as it was.
// -> { nodes: <count> }
function add(repo, env = process.env) {
  if (typeof repo !== 'string' || !repo.trim()) throw new Error('add: a repo name is required');
  const nodes = Object.keys(loadNodes(env));
  const file = pendingFile(env);
  const store = state.readJson(file, {});
  for (const node of nodes) {
    store[node] = [...new Set([...(store[node] || []), repo])].sort();
  }
  state.writeText(file, `${JSON.stringify(store, null, 1)}\n`);
  return { nodes: nodes.length };
}

module.exports = { add, pendingFor, pendingFile };
