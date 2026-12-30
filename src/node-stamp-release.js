'use strict';

// A node stamp (src/node-stamp-task.js) is taken back when the node shows it will not run the task: the task id is in the node's held list (it has an
// ended copy) and not in its in-flight list, and the stamp is older than the start window. Without this the task is offered to nobody: wok's lanes skip
// a pinned task, and the dispatch claim drops every id the node holds. Run from the node's claim request (src/node-registry-server.js), no timer,
// and at most once in EVERY_MS per node: it lists every queue folder (seconds on a loaded disk the first time, then stats only).
const fs = require('fs');
const path = require('path');

const START_WINDOW_MS = 30 * 60 * 1000; // a freshly stamped task may still have an old ended copy on the node until it pulls it
const EVERY_MS = 5 * 60 * 1000;
const lastRun = new Map(); // node + folders -> when it last looked
const seen = new Map(); // record file -> { mtimeMs, pinnedWorker }, so an unchanged record is read once

function stampedAt(task, nodeId) {
  const prefix = `stamped for node ${nodeId};`;
  const event = (Array.isArray(task.history) ? task.history : []).filter((h) => h && h.stage === 'operator-assigned' && String(h.detail).startsWith(prefix)).pop();
  return event ? Date.parse(event.at) : NaN;
}

// -> the task ids whose stamp was taken back and which got a dispatch entry again. Never throws; a record that cannot be handled is logged and left.
function releaseEndedStamps({ nodeId, held = [], inflight = [], pipelineDirs = [], env = process.env, now = Date.now(), unstamp, enqueue, log = console.error }) {
  const ended = new Set(held);
  for (const id of inflight) ended.delete(id);
  const released = [];
  const key = [nodeId, ...pipelineDirs].join('\n');
  if (!ended.size || now - (lastRun.get(key) ?? -Infinity) < EVERY_MS) return released;
  lastRun.set(key, now);
  const take = unstamp || require('./node-stamp-task.js').unstampTask;
  const offer = enqueue || require('./dispatch-enqueue.js').enqueueTask;
  for (const pipelineDir of pipelineDirs) {
    for (const folder of ['pending', 'adhoc']) {
      const dir = path.join(pipelineDir, 'queue', folder);
      let names = [];
      try { names = fs.readdirSync(dir); } catch { continue; }
      for (const name of names) {
        if (!name.endsWith('.json') || !ended.has(name.slice(0, -5))) continue;
        const taskId = name.slice(0, -5);
        const file = path.join(dir, name);
        try {
          const { mtimeMs } = fs.statSync(file);
          const known = seen.get(file);
          if (known && known.mtimeMs === mtimeMs && known.pinnedWorker !== nodeId) continue;
          const task = JSON.parse(fs.readFileSync(file, 'utf8'));
          seen.set(file, { mtimeMs, pinnedWorker: task.pinnedWorker });
          if (task.pinnedWorker !== nodeId || task.leasedTo || !(now - stampedAt(task, nodeId) > START_WINDOW_MS)) continue;
          take({ taskId, nodeId, pipelineDir, env, now: () => now }); // refuses a task with a live lease
          offer(taskId, pipelineDir, { env, event: `node ${nodeId} holds an ended copy` });
          released.push(taskId);
        } catch (e) {
          log(`node-stamp-release: ${taskId} left stamped for ${nodeId}: ${e.message}`);
        }
      }
    }
  }
  return released;
}

module.exports = { releaseEndedStamps, START_WINDOW_MS, EVERY_MS };
