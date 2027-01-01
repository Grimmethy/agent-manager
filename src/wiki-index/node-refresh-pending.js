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

// The last result per node and repo, written by the refresh step: { <node id>: { <repo>: { status, reason } } }. Read only; nothing here writes it.
const skippedFile = (env = process.env) => path.join(state.stateDir(env), 'node-refresh-skipped.json');

// -> [{ nodeId, repo, reason }] for every node and repo whose last stored result has status 'skipped'. Returns [] when the file is
// missing, unreadable or not JSON, and skips any entry that is not an object, so it never throws.
function skippedRows(env = process.env) {
  let store;
  try {
    store = state.readJson(skippedFile(env), {});
  } catch {
    return [];
  }
  if (!store || typeof store !== 'object' || Array.isArray(store)) return [];
  const rows = [];
  for (const [nodeId, repos] of Object.entries(store)) {
    if (!repos || typeof repos !== 'object' || Array.isArray(repos)) continue;
    for (const [repo, result] of Object.entries(repos)) {
      if (!result || typeof result !== 'object' || Array.isArray(result)) continue;
      if (result.status !== 'skipped') continue;
      rows.push({ nodeId, repo, reason: result.reason == null ? '' : String(result.reason) });
    }
  }
  return rows;
}

// Removes `repos` from `node`'s pending list once their clean copies are refreshed (the node's heartbeat reported them). A node left with no repos loses its key.
// Writes only when something changed. An unknown node or repo changes nothing. -> { changed: boolean }
function acknowledge(node, repos, env = process.env) {
  const file = pendingFile(env);
  const store = state.readJson(file, {});
  const list = store[node] || [];
  const left = list.filter((r) => !repos.includes(r));
  if (left.length === list.length) return { changed: false };
  if (left.length) store[node] = left;
  else delete store[node];
  state.writeText(file, `${JSON.stringify(store, null, 1)}\n`);
  return { changed: true };
}

module.exports = { add, pendingFor, acknowledge, pendingFile, skippedFile, skippedRows };
