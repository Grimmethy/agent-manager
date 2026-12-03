'use strict';

// Node lane feed (node lane feeder 3/3): a node pins each task that wok stamped for it (src/node-stamp-task.js) to a free cloud lane, one task per lane, from the heartbeat event.
// A task is "stamped for this node" when it sits in <pipelineDir>/queue/pending or queue/adhoc with leasedTo and pinnedWorker both equal to this node's id (the claim copies the stamp
// along, src/node-claim.js). A lane is free when it is a cloud lane, switched off, and has no pin record. pinTaskToLane (src/pinned-lane.js, which accepts the node's own stamp) switches
// the lane on for that one task and settlePins switches it off again when the task has left; nothing here switches a lane on by itself, touches a lane that is on or already pinned, or
// pins a task that is not stamped for this node.
//   feedLanes({ env, pipelineDir, pin, settle, lanes, isOff, readPin, now, fs }) -> { fed: [{ taskId, laneId }], skipped: [{ taskId, laneId?, reason }] }
// settle runs first. Tasks are taken oldest first; each pairs with the next free lane. A refused pin skips that task AND drops that lane for this call (a lane-level refusal such as a missing
// gateway must not be tried again for every task); the next heartbeat tries again. Nothing throws. One audit line per pin or skip goes to <pipelineDir>/instances/lane-feed.log.
// No timers: the heartbeat is the trigger, and it only calls this when AGENT_MANAGER_LANE_FEED is exactly 'on'.

const nodeFs = require('fs');
const path = require('path');
const pinnedLane = require('./pinned-lane');
const lanesModule = require('./lanes');
const workerSwitch = require('./worker-switch');

const FOLDERS = ['pending', 'adhoc'];
const LOG_FILE = 'lane-feed.log';

function stampedTasks(fs, pipelineDir, nodeId) {
  const found = [];
  for (const folder of FOLDERS) {
    const dir = path.join(pipelineDir, 'queue', folder);
    let names;
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
    } catch (e) {
      continue;
    }
    for (const name of names) {
      const file = path.join(dir, name);
      try {
        const task = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (task && task.leasedTo === nodeId && task.pinnedWorker === nodeId) found.push({ taskId: name.replace(/\.json$/, ''), mtimeMs: fs.statSync(file).mtimeMs });
      } catch (e) {
        // an unreadable record is not ours to feed
      }
    }
  }
  return found.sort((a, b) => a.mtimeMs - b.mtimeMs);
}

function feedLanes(opts = {}) {
  const env = opts.env || process.env;
  const fs = opts.fs || nodeFs;
  const { pipelineDir } = opts;
  const nodeId = String(env.AGENT_MANAGER_NODE_ID || '').trim();
  const out = { fed: [], skipped: [] };
  if (!nodeId || !pipelineDir) return out;
  const nowMs = (opts.now || Date.now)();
  const audit = (line) => {
    try {
      fs.mkdirSync(path.join(pipelineDir, 'instances'), { recursive: true });
      fs.appendFileSync(path.join(pipelineDir, 'instances', LOG_FILE), `${new Date(nowMs).toISOString()} ${line}\n`);
    } catch (e) {
      // an audit that cannot be written must not stop the feed
    }
  };
  try {
    (opts.settle || (() => pinnedLane.settlePins({ env })))();
    const isOff = opts.isOff || ((id) => workerSwitch.isSwitchedOff(id, env));
    const readPin = opts.readPin || ((id) => pinnedLane.readPin(id, env));
    const pin = opts.pin || ((taskId, laneId, o) => pinnedLane.pinTaskToLane(taskId, laneId, o));
    const free = (opts.lanes ? opts.lanes() : lanesModule.getLanes(env))
      .filter((lane) => lane && lane.provider === 'cloud' && isOff(lane.id) && !readPin(lane.id))
      .map((lane) => lane.id);
    for (const { taskId } of stampedTasks(fs, pipelineDir, nodeId)) {
      if (free.length === 0) break;
      const laneId = free.shift();
      try {
        pin(taskId, laneId, { env, queueDir: path.join(pipelineDir, 'queue') });
        out.fed.push({ taskId, laneId });
        audit(`pinned ${taskId} -> ${laneId}`);
      } catch (e) {
        const reason = String((e && e.message) || e).slice(0, 200);
        out.skipped.push({ taskId, laneId, reason });
        audit(`skipped ${taskId} (lane ${laneId} dropped for this call): ${reason}`);
      }
    }
  } catch (e) {
    out.skipped.push({ taskId: null, reason: String((e && e.message) || e).slice(0, 200) });
    audit(`error: ${out.skipped[out.skipped.length - 1].reason}`);
  }
  return out;
}

module.exports = { feedLanes, stampedTasks, LOG_FILE };
