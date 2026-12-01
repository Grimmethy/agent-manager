'use strict';

// Pin a task to a specific worker lane: lift the lane's disabled-workers marker, start its
// gateway, claim only the pinned task, and switch the lane back to inactive when the task
// finishes.
//
// Dependences:
//   src/gateway-control.js  startGateway(laneId) / stopGateway(laneId)  (HUB1058 · 2/4)
//   src/worker-switch.js    isDisabled(id) / enable(id) / disable(id)
//   src/lanes.js            laneById(id) / getLanes()
//
// Contract:
//   - No setInterval / setTimeout re-arming / while-true sleep loops.
//   - Completion is detected via a task-state-change event (emitted by the dashboard or
//     any pipeline component that observes a task moving out of drafting/review).
//   - Model access goes through src/local-client.js; this module never talks to Ollama.
//   - instances.py imports pinTaskToLane from this module.

const fs = require('fs');
const path = require('path');
const { isDisabled, enable, disable } = require('./worker-switch.js');
const { laneById } = require('./lanes.js');
const { startGateway, stopGateway } = require('./gateway-control.js');
const { EventEmitter } = require('events');

// Per-process task-state-change bus. Components that observe a task leaving a live state
// (drafting/review/coordinating) should emit on this emitter so that pinned-lane's
// completion listener fires without polling.
const taskStateBus = new EventEmitter();
taskStateBus.setMaxListeners(64);

// Track active pins so we can clean up listeners and state.
const activePins = new Map(); // taskId -> { laneId, resolve }

// Resolve the pipeline's queue directory (where task JSON files live). Mirrors the
// derivation used by every other queue-aware module in this repo: AGENT_MANAGER_PIPELINE_DIR
// if set, else the repo root (derived from AGENT_MANAGER_REPO_ROOT or process.cwd()).
function resolveQueueDir(env = process.env) {
  const pipelineDir = env.AGENT_MANAGER_PIPELINE_DIR || env.AGENT_MANAGER_REPO_ROOT || process.cwd();
  return path.join(pipelineDir, 'queue');
}

// Detect whether a lane is currently inactive (disabled). A lane is inactive when its
// disabled-workers marker exists; this mirrors worker-switch.js's isDisabled() which also
// considers machine pauses (node/global), so a paused system keeps the lane inactive too.
function isLaneInactive(laneId, env = process.env) {
  try {
    return isDisabled(laneId);
  } catch {
    return true; // a broken marker file = treat as inactive, don't crash the pin
  }
}

// Lift the disabled-workers marker for the lane. Returns true if the marker was present
// and has been removed; false if the lane was already active (no marker to lift).
function liftDisabledMarker(laneId, env = process.env) {
  try {
    if (isDisabled(laneId)) {
      enable(laneId);
      return true;
    }
    return false;
  } catch (e) {
    // Never let a broken marker kill the pin: log and continue. The lane might still be
    // inactive, but we don't want to abort the whole operation because of a stale file.
    process.stderr.write(`[pinned-lane] failed to lift disabled marker for ${laneId}: ${e.message}\n`);
    return false;
  }
}

// Switch the lane back to inactive (re-apply the disabled-workers marker). Best-effort:
// a failure here is logged but does not throw -- the lane will be re-enabled by the next
// claim cycle anyway if the marker is broken.
function switchLaneInactive(laneId, env = process.env) {
  try {
    disable(laneId);
  } catch (e) {
    process.stderr.write(`[pinned-lane] failed to switch lane ${laneId} inactive: ${e.message}\n`);
  }
}

// Set the pinnedWorker field on a task JSON file in queue/pending/. This is what makes
// next-claimable-task.js hand the task to a specific lane, skipping the priority sort.
// The pin is one-shot: once the task is claimed, pinnedWorker is cleared by the claim
// loop (local-draft.js).
async function setPinnedWorker(taskId, laneId, env = process.env) {
  const queueDir = resolveQueueDir(env);
  const pendingDir = path.join(queueDir, 'pending');

  // Ensure the pending directory exists.
  try {
    fs.mkdirSync(pendingDir, { recursive: true });
  } catch (e) {
    throw new Error(`cannot create pending directory ${pendingDir}: ${e.message}`);
  }

  const taskPath = path.join(pendingDir, `${taskId}.json`);

  // Read the existing task JSON (or create a minimal one if it doesn't exist yet).
  let task;
  try {
    const text = fs.readFileSync(taskPath, 'utf8');
    task = JSON.parse(text);
  } catch (e) {
    if (e.code === 'ENOENT') {
      task = { id: taskId, source: 'pinned-lane', title: `Pinned task ${taskId}` };
    } else {
      throw new Error(`cannot read task ${taskPath}: ${e.message}`);
    }
  }

  // Stamp pinnedWorker and record the operator action in the task's history.
  task.pinnedWorker = laneId;
  task.history = task.history || [];
  task.history.push({
    stage: 'operator-assigned',
    at: new Date().toISOString(),
    detail: `pinned to ${laneId} by pinned-lane.js`,
  });

  // Write atomically (same pattern as worker-switch.js's writeJsonAtomicSync).
  const tmpPath = `${taskPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(task, null, 2), 'utf8');
  fs.renameSync(tmpPath, taskPath);

  return task;
}

// Register a one-shot listener for the pinned task's completion. When the task leaves a
// live state (drafting/review/coordinating), we stop the gateway and switch the lane
// back to inactive. The listener is removed after firing so it doesn't leak.
function onTaskComplete(taskId, laneId, resolve) {
  const onStateChange = (event) => {
    if (event.taskId !== taskId) return;

    // A task is "complete" when it leaves any live state and enters a terminal one.
    const LIVE_STATES = ['drafting', 'review', 'coordinating'];
    if (!LIVE_STATES.includes(event.fromState)) return; // didn't start in a live state
    if (LIVE_STATES.includes(event.toState)) return;   // still in a live state

    // Task is done. Clean up.
    activePins.delete(taskId);
    taskStateBus.removeListener('task-state-change', onStateChange);

    // Stop the gateway (best-effort: log failures but don't throw).
    stopGateway(laneId).catch((e) => {
      process.stderr.write(`[pinned-lane] stopGateway failed for ${laneId}: ${e.message}\n`);
    });

    // Switch the lane back to inactive.
    switchLaneInactive(laneId);

    // Resolve the outer promise.
    resolve({ laneId, taskId, success: true });
  };

  taskStateBus.on('task-state-change', onStateChange);
  return onStateChange;
}

// Main entry point: pin taskId to laneId.
//
// Steps:
//   1. Validate the lane exists.
//   2. Detect if the lane is inactive; if so, lift the disabled-workers marker.
//   3. Start the gateway for the lane (via gateway-control.js).
//   4. Claim only the pinned task (set pinnedWorker on the task).
//   5. Register a task-state-change listener for completion.
//
// Returns a promise that resolves when the task is complete (gateway stopped, lane inactive).
async function pinTaskToLane(taskId, laneId, env = process.env) {
  // 1. Validate the lane.
  const lane = laneById(laneId, env);
  if (!lane) {
    throw new Error(`unknown lane: ${laneId}`);
  }

  // 2. Detect inactivity and lift marker.
  const wasInactive = isLaneInactive(laneId, env);
  if (wasInactive) {
    liftDisabledMarker(laneId, env);
  }

  // 3. Start the gateway.
  await startGateway(laneId, env);

  // 4. Claim only the pinned task.
  await setPinnedWorker(taskId, laneId, env);

  // 5. Register completion listener and return a promise.
  return new Promise((resolve) => {
    onTaskComplete(taskId, laneId, resolve);
  });
}

module.exports = {
  pinTaskToLane,
  isLaneInactive,
  liftDisabledMarker,
  switchLaneInactive,
  setPinnedWorker,
  taskStateBus,
  activePins,
  resolveQueueDir,
};
