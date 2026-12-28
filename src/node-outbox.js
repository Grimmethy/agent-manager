'use strict';

// Node outbox (multi-node plan, piece 7b): tells a worker whether it runs on a NODE (a machine other than wok). A node worker stops after the draft stage:
// scripts/local-worker.sh files the drafted record in queue/node-outbox/ (or queue/node-review/, see draftDestination) instead of queue/review/, and
// src/node-package-send.js ships it to wok, where the ordinary review, apply, verifier and merge run. A node worker is one whose AGENT_MANAGER_NODE_ID (trimmed)
// is non-empty and not 'wok' (workerNode in src/node-affinity.js, the same rule the claim filter uses).
//
//   node src/node-outbox.js is-node      exit 0 on a node worker, 1 on wok (reads the process environment).
//   node src/node-outbox.js draft-dest   prints node-review when the worker is a node and AGENT_MANAGER_NODE_REVIEWS is shadow or on, else node-outbox; exit 0.
//   anything else prints usage and exits 2.

const { workerNode, LEDGER_OWNER } = require('./node-affinity.js');

function isNodeWorker(env = process.env) {
  return workerNode(env.AGENT_MANAGER_NODE_ID) !== LEDGER_OWNER;
}

// Where a node's finished draft is filed. node-review only on a node with AGENT_MANAGER_NODE_REVIEWS exactly 'shadow' or 'on'; node-outbox otherwise
// (unset, empty, 'off', an unknown value, or a wok worker).
function draftDestination(env = process.env) {
  const sw = env.AGENT_MANAGER_NODE_REVIEWS;
  return isNodeWorker(env) && (sw === 'shadow' || sw === 'on') ? 'node-review' : 'node-outbox';
}

function main(argv = process.argv.slice(2), env = process.env, err = process.stderr, out = process.stdout) {
  if (argv.length === 1 && argv[0] === 'is-node') return isNodeWorker(env) ? 0 : 1;
  if (argv.length === 1 && argv[0] === 'draft-dest') {
    out.write(draftDestination(env) + '\n');
    return 0;
  }
  err.write('usage: node src/node-outbox.js is-node|draft-dest\n');
  return 2;
}

// process.exitCode (not process.exit) so the draft-dest line is flushed before the process ends.
if (require.main === module) process.exitCode = main();

module.exports = { isNodeWorker, draftDestination, main };
