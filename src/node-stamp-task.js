'use strict';

// Node stamp (node lane feeder 2/3): wok hands ONE chosen task to ONE node by stamping pinnedWorker = <node id> on it. src/node-claim.js claimNext offers a node an unleased task
// whose pinnedWorker is absent or equals the claimant, and ranks pinned tasks first, so only that node's pull claims it, before anything else. On the node, pinTaskToLane
// (src/pinned-lane.js) then replaces the stamp with a cloud lane (feeder piece 1/3).
//   stampTaskForNode({ taskId, nodeId, pipelineDir, env, fs, now, isDependencyMet, carryModel }) -> { taskId, nodeId, folder, stampedAt, carryModel? }; throws Error('<reason>') on a refusal, writing nothing.
//   unstampTask({ taskId, nodeId, pipelineDir, env, fs, now })                          -> { taskId, nodeId, unstamped: true }; removes a stamp equal to nodeId (and its carryModel) from a task still unleased.
// carryModel (escalation lanes, owner 2026-12-09): an overseer carry sent to a node names the model it must run on. It is written in the SAME write as the stamp, so the
// node can never claim the stamped task without it (the node's lane feed, src/node-lane-feed.js, switches its lane to that model for the one task).
// A task is stampable when it is in <pipelineDir>/queue/pending or queue/adhoc, has no pinnedWorker, has no live lease (src/lease-ledger.js leaseFor), its dependsOn predecessors are
// merged (isDependencySatisfied of src/task-sources.js, the check pinTaskToLane uses for an adhoc task) and nodeId is registered (src/node-registry.js loadNodes). It moves nothing, never
// touches a claimed task, and writes the record atomically. No timers, no network.
// CLI: node src/node-stamp-task.js <taskId> <nodeId> [--pipeline-dir D] [--carry-model M]       stamp
//      node src/node-stamp-task.js unstamp <taskId> <nodeId> [--pipeline-dir D]  take the stamp back
// One JSON line on stdout; exit 1 with {"error": "..."} when refused. The pipeline dir defaults to AGENT_MANAGER_PIPELINE_DIR.

const nodeFs = require('fs');
const path = require('path');
const { loadNodes, readNodeRecord } = require('./node-registry');
const { leaseFor } = require('./lease-ledger');
const { isDependencySatisfied } = require('./task-sources');
const { SOURCE: QUESTION_SOURCE } = require('./question');

const FOLDERS = ['pending', 'adhoc'];
const ID_RE = /^[A-Za-z0-9._-]+$/;
const MODEL_RE = /^[A-Za-z0-9._:-]+$/;

function locate(fs, pipelineDir, taskId) {
  for (const folder of FOLDERS) {
    const file = path.join(pipelineDir, 'queue', folder, `${taskId}.json`);
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (e) {
      continue;
    }
    try {
      return { file, folder, task: JSON.parse(text) };
    } catch (e) {
      throw new Error(`'${taskId}' in queue/${folder}/ is not readable JSON`);
    }
  }
  return null;
}

function writeAtomic(fs, file, task) {
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(task, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

// The same rule as isLive in src/lease-ledger.js (not exported): state 'lent' and an expiry still in the future.
function hasLiveLease(taskId, env, nowMs) {
  const lease = leaseFor(taskId, env);
  return Boolean(lease) && lease.state === 'lent' && Date.parse(lease.expiresAt) > nowMs;
}

function check({ taskId, nodeId, pipelineDir }) {
  if (!ID_RE.test(String(taskId || ''))) throw new Error(`'${taskId}' is not a task id`);
  if (typeof nodeId !== 'string' || !nodeId) throw new Error('a node id is required');
  if (typeof pipelineDir !== 'string' || !pipelineDir) throw new Error('a pipeline dir is required');
}
function checkModel(carryModel) {
  if (carryModel !== undefined && carryModel !== null && !(typeof carryModel === 'string' && MODEL_RE.test(carryModel))) throw new Error(`carryModel '${String(carryModel).slice(0, 60)}' is not a model name`);
}

function stampTaskForNode(opts = {}) {
  check(opts);
  checkModel(opts.carryModel);
  const { taskId, nodeId, pipelineDir } = opts;
  const env = opts.env || process.env;
  const fs = opts.fs || nodeFs;
  const nowMs = (opts.now || Date.now)();
  const depMet = opts.isDependencyMet || isDependencySatisfied;
  if (!Object.prototype.hasOwnProperty.call(loadNodes(env), nodeId)) throw new Error(`node '${nodeId}' is not registered`);
  const nodeRecord = readNodeRecord(nodeId, env);
  if (nodeRecord && nodeRecord.pullState === 'gave-up') throw new Error(`node '${nodeId}' has stopped pulling: gave up since ${nodeRecord.pullSince}, reason: ${nodeRecord.pullReason}`);
  const pullUnknown = !nodeRecord || nodeRecord.pullState === undefined || nodeRecord.pullState === 'unknown';
  const found = locate(fs, pipelineDir, taskId);
  if (!found) throw new Error(`'${taskId}' is not in queue/pending or queue/adhoc`);
  const { file, folder, task } = found;
  if (task.source === QUESTION_SOURCE) throw new Error(`'${taskId}' is a question: it is answered on the primary, never on a node`);
  if (task.pinnedWorker) throw new Error(`'${taskId}' is already pinned to ${task.pinnedWorker}`);
  if (hasLiveLease(taskId, env, nowMs)) throw new Error(`'${taskId}' has a live lease`);
  const unmet = (Array.isArray(task.dependsOn) ? task.dependsOn : []).find((dep) => !depMet(pipelineDir, dep));
  if (unmet !== undefined) throw new Error(`'${taskId}' dependsOn ${unmet} is not merged yet`);
  const stampedAt = new Date(nowMs).toISOString();
  task.pinnedWorker = nodeId;
  if (opts.carryModel) task.carryModel = opts.carryModel;
  task.history = Array.isArray(task.history) ? task.history : [];
  task.history.push({ stage: 'operator-assigned', at: stampedAt, detail: `stamped for node ${nodeId}; only that node's pull claims it${opts.carryModel ? `; a carry on ${opts.carryModel}` : ''}` });
  writeAtomic(fs, file, task);
  const result = opts.carryModel ? { taskId, nodeId, folder, stampedAt, carryModel: opts.carryModel } : { taskId, nodeId, folder, stampedAt };
  if (pullUnknown) result.warning = `node '${nodeId}' pull state is unknown; stamped anyway`;
  return result;
}

function unstampTask(opts = {}) {
  check(opts);
  const { taskId, nodeId, pipelineDir } = opts;
  const env = opts.env || process.env;
  const fs = opts.fs || nodeFs;
  const nowMs = (opts.now || Date.now)();
  const found = locate(fs, pipelineDir, taskId);
  if (!found) throw new Error(`'${taskId}' is not in queue/pending or queue/adhoc`);
  const { file, task } = found;
  if (task.pinnedWorker !== nodeId) throw new Error(`'${taskId}' is not stamped for node ${nodeId}`);
  if (hasLiveLease(taskId, env, nowMs)) throw new Error(`'${taskId}' has a live lease: the node already claimed it`);
  delete task.pinnedWorker;
  const hadModel = typeof task.carryModel === 'string' ? task.carryModel : null;
  delete task.carryModel;
  task.history = Array.isArray(task.history) ? task.history : [];
  task.history.push({ stage: 'operator-assigned', at: new Date(nowMs).toISOString(), detail: `unstamped from node ${nodeId}${hadModel ? ` (carry on ${hadModel} taken back)` : ''}` });
  writeAtomic(fs, file, task);
  return { taskId, nodeId, unstamped: true };
}

function flag(args, name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function main(argv = process.argv.slice(2), env = process.env) {
  const undo = argv[0] === 'unstamp';
  const [taskId, nodeId] = undo ? [argv[1], argv[2]] : [argv[0], argv[1]];
  const pipelineDir = flag(argv, '--pipeline-dir') || env.AGENT_MANAGER_PIPELINE_DIR;
  if (!pipelineDir) throw new Error('--pipeline-dir (or AGENT_MANAGER_PIPELINE_DIR) is required');
  const carryModel = undo ? undefined : flag(argv, '--carry-model');
  return (undo ? unstampTask : stampTaskForNode)({ taskId, nodeId, pipelineDir, env, ...(carryModel !== undefined ? { carryModel } : {}) });
}

if (require.main === module) {
  try {
    process.stdout.write(`${JSON.stringify(main())}\n`);
  } catch (e) {
    process.stdout.write(`${JSON.stringify({ error: e.message })}\n`);
    process.exit(1);
  }
}

module.exports = { stampTaskForNode, unstampTask, main };
