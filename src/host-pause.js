'use strict';

// Host pause for a lane whose model runs on ANOTHER machine (rx580 FF-3, owner 2026-12-09, design doc carry-work/design-rx580-site-yield-2026-12-09.md R2/R3).
//
// The RX580 lane runs on wok but its model is served by grimm, which also hosts the live websites. grimm's src/site-traffic-monitor.js sets grimm's own
// node pause when a visitor arrives (one visitor, every hosted site port, 10 quiet minutes to clear: FF-1), and grimm's src/node-heartbeat.js reports it
// to wok every minute as `paused` in wok's node registry (src/node-registry.js nodes.json). grimm's pause only stops grimm's OWN workers; this module is how
// a wok lane sees it.
//
// A lane names the node that serves its model with the optional lanes.json field "node" (src/lanes.js -> lane.node and env AGENT_MANAGER_LANE_NODE).
// A lane without one is never host-paused, so every other lane is untouched.
//
//   hostPause(nodeId)        {node, since, reason} while that node's last heartbeat says paused and is fresh (src/node-registry.js staleMinutes), else null.
//                            A stale or missing heartbeat counts as NOT paused, like every other pause here: a broken signal must never stall the pipeline.
//   laneHostPause(laneId)    the same for the node named by that lane, or null.
//   watchHostPause(node, cb) calls cb(info) once when the node becomes paused: an fs.watch on the registry directory (the heartbeat rewrites nodes.json),
//                            no timer and no poll. Returns {close}. Used by src/ollama-http.js to stop a model call already in flight.
//
// CLI (scripts/local-worker.sh): node src/host-pause.js lane <laneId>  -> prints the JSON and exits 0 while paused; exits 1 when not (prints nothing).

const fs = require('fs');
const path = require('path');
const { loadNodes, nodesDir, staleMinutes, isValidNodeId } = require('./node-registry.js');

function hostPause(nodeId, env = process.env, now = Date.now()) {
  try {
    if (!isValidNodeId(nodeId)) return null;
    const record = loadNodes(env)[nodeId];
    if (!record || record.paused !== true) return null;
    const seen = Date.parse(record.lastSeen);
    if (!Number.isFinite(seen) || now - seen > staleMinutes(env) * 60 * 1000) return null;
    return { node: nodeId, since: record.pausedSince || record.lastSeen, reason: 'site in use' };
  } catch (_) {
    return null;
  }
}

function laneNode(laneId, env = process.env, deps = {}) {
  try {
    const lane = (deps.laneById || ((id) => require('./lanes.js').laneById(id, env)))(laneId);
    return lane && lane.node ? lane.node : null;
  } catch (_) {
    return null;
  }
}

function laneHostPause(laneId, env = process.env, now = Date.now(), deps = {}) {
  const node = laneNode(laneId, env, deps);
  return node ? hostPause(node, env, now) : null;
}

function watchHostPause(nodeId, onPause, env = process.env, deps = {}) {
  const check = deps.check || (() => hostPause(nodeId, env, Date.now()));
  let done = false;
  let watcher = null;
  const close = () => { done = true; if (watcher) { try { watcher.close(); } catch (_) { /* already closed */ } watcher = null; } };
  const fire = () => {
    if (done) return;
    const info = check();
    if (info) { close(); onPause(info); }
  };
  try {
    watcher = (deps.watch || fs.watch)(nodesDir(env), { persistent: false }, fire);
    if (watcher && typeof watcher.on === 'function') watcher.on('error', () => close());
  } catch (_) {
    watcher = null;                                             // no registry directory: nothing to watch, the call runs as before
  }
  return { close, fire };
}

function main(argv = process.argv.slice(2)) {
  if (argv[0] === 'lane' && argv[1]) {
    const info = laneHostPause(argv[1]);
    if (!info) return 1;
    process.stdout.write(`${JSON.stringify(info)}\n`);
    return 0;
  }
  process.stderr.write('usage: node src/host-pause.js lane <laneId>\n');
  return 2;
}

if (require.main === module) process.exitCode = main();

module.exports = { hostPause, laneNode, laneHostPause, watchHostPause, main };
