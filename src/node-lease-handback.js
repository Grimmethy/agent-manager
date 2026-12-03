'use strict';

// Node lease hand-back: a task this node claimed, whose draft sits in queue/drafting/<lane>/ of a lane that is switched off and not working, will never be finished here. It still counts
// as held (src/node-pull-entry.js countHeldTasks), so a node whose lanes were stopped fills its cap (AGENT_MANAGER_NODE_MAX_TASKS) with such records and never pulls again. This step gives
// each of them back to wok and puts the local copy aside:
//   1. POST <registry>/release {id: nodeId, taskId} with the node token (the claim or heartbeat URL with its last segment swapped for /release, as src/node-pull.js releaseLease does). HTTP 200 (lease dropped)
//      and 409 (the lease is not this node's any more: expired or re-lent) both mean wok no longer counts the task as held here; any other answer, or no answer, keeps the record.
//   2. only then move the record to <pipelineDir>/held/lease-handback/<time>-<name>. Nothing is deleted; the partial draft stays in the record.
//   3. one audit line per record in <pipelineDir>/instances/lease-handback.log.
// handBackStranded({ env, pipelineDir, post, isOff, laneWorking, isAlive, fs, now }) -> { released: [{ taskId, laneId, status }], skipped: [{ taskId, laneId, reason }] }; never throws.
// A lane is stranded when isOff(laneId) (src/worker-switch.js isSwitchedOff) and laneWorking(laneId) is false (its heartbeat file instances/<lane>.json says 'working' AND its pid is alive). A record counts only when leasedTo equals
// this node's id (AGENT_MANAGER_NODE_ID). The heartbeat calls this only when AGENT_MANAGER_LEASE_HANDBACK is exactly 'on'. No timers.

const http = require('http');
const https = require('https');
const nodeFs = require('fs');
const path = require('path');
const { readToken } = require('./node-heartbeat');
const workerSwitch = require('./worker-switch');

const POST_TIMEOUT_MS = 15000;

// Default post(url, headers, body): resolves { status }; rejects on a connection error or a timeout.
function defaultPost(url, headers, body) {
  return new Promise((resolve, reject) => {
    const mod = String(url).startsWith('https:') ? https : http;
    const req = mod.request(url, { method: 'POST', headers: { ...headers, 'Content-Length': Buffer.byteLength(body) }, timeout: POST_TIMEOUT_MS }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

// True only when the lane's heartbeat file says 'working' AND the pid it names is a live process: a heartbeat file outlives a stopped lane (a stopped lane's file kept saying 'working' for
// hours), so the file alone proves nothing. ESRCH means no such process; EPERM means it exists.
function defaultIsAlive(pid) {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}
function defaultLaneWorking(pipelineDir, laneId, fs, isAlive) {
  try {
    const beat = JSON.parse(fs.readFileSync(path.join(pipelineDir, 'instances', `${laneId}.json`), 'utf8'));
    return beat.status === 'working' && Number.isInteger(Number(beat.pid)) && Number(beat.pid) > 0 && isAlive(beat.pid);
  } catch (e) {
    return false;
  }
}

async function handBackStranded(opts = {}) {
  const env = opts.env || process.env;
  const fs = opts.fs || nodeFs;
  const { pipelineDir } = opts;
  const out = { released: [], skipped: [] };
  const nodeId = String(env.AGENT_MANAGER_NODE_ID || '').trim();
  // The registry URL the node already knows: the claim URL (src/node-pull.js) or else the heartbeat URL (src/node-heartbeat.js); both live on the same registry intake.
  const baseUrl = String(env.AGENT_MANAGER_CLAIM_URL || env.AGENT_MANAGER_NODE_URL || '').trim();
  const tokenFile = String(env.AGENT_MANAGER_NODE_TOKEN_FILE || '').trim();
  if (!nodeId || !pipelineDir || !baseUrl || !tokenFile) return out;
  const releaseUrl = baseUrl.replace(/\/(claim|heartbeat)$/, '/release');
  if (releaseUrl === baseUrl) return out;
  const nowMs = (opts.now || Date.now)();
  const stamp = new Date(nowMs).toISOString();
  const post = opts.post || defaultPost;
  const isOff = opts.isOff || ((id) => workerSwitch.isSwitchedOff(id, env));
  const laneWorking = opts.laneWorking || ((id) => defaultLaneWorking(pipelineDir, id, fs, opts.isAlive || defaultIsAlive));
  const audit = (line) => {
    try {
      fs.mkdirSync(path.join(pipelineDir, 'instances'), { recursive: true });
      fs.appendFileSync(path.join(pipelineDir, 'instances', 'lease-handback.log'), `${stamp} ${line}\n`);
    } catch (e) {
      // an audit that cannot be written must not stop the hand-back
    }
  };
  try {
    const token = readToken(tokenFile);
    const draftingDir = path.join(pipelineDir, 'queue', 'drafting');
    let lanes = [];
    try {
      lanes = fs.readdirSync(draftingDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch (e) {
      return out;
    }
    for (const laneId of lanes) {
      if (!isOff(laneId) || laneWorking(laneId)) continue;
      const dir = path.join(draftingDir, laneId);
      for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.json'))) {
        const file = path.join(dir, name);
        const taskId = name.replace(/\.json$/, '');
        let record;
        try {
          record = JSON.parse(fs.readFileSync(file, 'utf8'));
        } catch (e) {
          continue;
        }
        if (!record || record.leasedTo !== nodeId) continue;
        try {
          const answer = await post(releaseUrl, { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, JSON.stringify({ id: nodeId, taskId }));
          if (!answer || (answer.status !== 200 && answer.status !== 409)) {
            const reason = `the registry answered HTTP ${answer && answer.status}`;
            out.skipped.push({ taskId, laneId, reason });
            audit(`kept ${taskId} (lane ${laneId}): ${reason}`);
            continue;
          }
          const heldDir = path.join(pipelineDir, 'held', 'lease-handback');
          fs.mkdirSync(heldDir, { recursive: true });
          fs.renameSync(file, path.join(heldDir, `${stamp.replace(/[:.]/g, '-')}-${name}`));
          out.released.push({ taskId, laneId, status: answer.status });
          audit(`handed back ${taskId} (lane ${laneId} off): HTTP ${answer.status}, record moved to held/lease-handback/`);
        } catch (e) {
          const reason = String((e && e.message) || e).slice(0, 160);
          out.skipped.push({ taskId, laneId, reason });
          audit(`kept ${taskId} (lane ${laneId}): ${reason}`);
        }
      }
    }
  } catch (e) {
    out.skipped.push({ taskId: null, reason: String((e && e.message) || e).slice(0, 160) });
    audit(`error: ${out.skipped[out.skipped.length - 1].reason}`);
  }
  return out;
}

module.exports = { handBackStranded };
