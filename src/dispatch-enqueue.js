'use strict';

// FF-11 (feature dispatch-queue-one-ordered-queue-every-lane-claims-from-...): every claimable task gets a dispatch entry the moment it becomes
// claimable. This is the EVENT half only. The callers are the four moments a task becomes claimable:
//   1. filing        src/queue-adhoc-task.js queueAdhocTask(), after the record is written (no unmet dependsOn)
//   2. requeue       python/dashboard/routes/task.py api_task_requeue (through scripts/dispatch-enqueue.js)
//   3. NC answer     python/dashboard/routes/task.py api_task_answer_clarification and api_task_resolve_clarification
//   4. dependency    python/dashboard/routes/pipeline_1_more.py _record_merge_in_task_file, after mergedAt is stamped:
//      cleared      enqueueReleasedDependents() adds an entry for every task in that project whose dependsOn is now fully satisfied.
// The ORDER is not decided here: the entry is appended at the end and the overseer (agent-manager-pipeline-ops src/overseer-drain.js) re-orders the
// whole queue on its next pass (Feature Forge rank, then premium and friction fixes, then maintenance). Entries keep the closed store schema
// (src/dispatch-queue-store.js); there is no sort-key field.
//
// Rules:
// - Only a REGISTERED project's live queue gets entries: the project argument (a label, a repo root, or a pipeline dir) must resolve in projects.json,
//   else it is a no-op ('unregistered project'). Test runs and carry.sh's scratch pipelines use temp dirs, so they never touch the live dispatch queue.
// - One entry per task id: an existing entry is left alone ('already queued').
// - Same lock as a claim (dispatch-queue.lock, src/dispatch-claim.js). A busy lock is NOT waited for: the call returns 'lock busy' and logs it; the
//   overseer's next pass lists the task anyway. No timer, no retry loop, no poll.
// - AGENT_MANAGER_DISPATCH_ENQUEUE=off turns every call into a no-op ('switched off').
// - Never throws for an expected case; callers still wrap it, because a filing, a requeue, an answer or a merge must never fail because of this.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readQueue, writeQueue, queuePath } = require('./dispatch-queue-store.js');

const PREMIUM_LANE_TYPES = ['ornith', 'haiku', 'node'];
const NORMAL_LANE_TYPES = ['ornith', 'node'];

function real(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(String(p)); }
}

function switchedOff(env) {
  return String((env || process.env).AGENT_MANAGER_DISPATCH_ENQUEUE || '').trim().toLowerCase() === 'off';
}

// The registered project `project` names: a label (any case), a repo root, or a pipeline dir. null when it is not registered.
function resolveRegisteredProject(project, opts = {}) {
  const text = typeof project === 'string' ? project.trim() : '';
  if (!text) return null;
  const { listProjects, resolveProject } = require('./chat-projects.js');
  const list = opts.projects || listProjects({ registryPath: opts.registryPath });
  const byName = resolveProject(text, list);
  if (byName.project) return byName.project;
  const asReal = real(text);
  return list.find((p) => real(p.pipelineDir) === asReal) || null;
}

function laneTypesFor(premium) {
  return premium ? [...PREMIUM_LANE_TYPES] : [...NORMAL_LANE_TYPES];
}

function readRecord(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// The task's record in the project's adhoc/, pending/ or derived/ folder, or null.
function findQueuedRecord(pipelineDir, taskId) {
  for (const folder of ['adhoc', 'pending', 'derived']) {
    const rec = readRecord(path.join(pipelineDir, 'queue', folder, `${taskId}.json`));
    if (rec) return rec;
  }
  return null;
}

function logLine(historyPath, line) {
  try {
    require('./dispatch-claim.js').appendHistory(historyPath, line);
  } catch (_) { /* the log is best-effort; the entry (or its absence) is the real result */ }
}

// Adds one dispatch entry for taskId in `project`. Returns { added: true, entry } or { added: false, reason }.
// opts: premium (bool), event (label for the reason and the log), projects / registryPath (tests), lockPath / historyPath (tests), env.
function enqueueTask(taskId, project, opts = {}) {
  if (typeof taskId !== 'string' || !taskId.trim()) return { added: false, reason: 'no task id' };
  if (switchedOff(opts.env)) return { added: false, reason: 'switched off' };
  const registered = resolveRegisteredProject(project, opts);
  if (!registered) return { added: false, reason: 'unregistered project' };
  // The task's own record (adhoc/ or pending/ of that project), when there is one: a dependsOn that is not fully merged yet means the task is not
  // claimable, so it gets no entry now; its last dependency's merge adds it (enqueueReleasedDependents).
  const rec = findQueuedRecord(registered.pipelineDir, taskId);
  const deps = rec && Array.isArray(rec.dependsOn) ? rec.dependsOn : [];
  if (deps.length) {
    const satisfied = opts.isDependencySatisfied || require('./task-sources.js').isDependencySatisfied;
    if (!deps.every((d) => satisfied(registered.pipelineDir, d))) return { added: false, reason: 'waiting on dependencies' };
  }
  const premium = opts.premium === true || (rec !== null && rec.premiumPriority === true);
  const event = typeof opts.event === 'string' && opts.event.trim() ? opts.event.trim() : 'filing';
  const claim = require('./dispatch-claim.js');
  const stateDir = path.dirname(queuePath());
  const lockPath = opts.lockPath || path.join(stateDir, claim.LOCK_FILE);
  const historyPath = opts.historyPath || path.join(stateDir, claim.HISTORY_FILE);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  let fd;
  try {
    fd = claim.acquireLock(lockPath);
  } catch (err) {
    logLine(historyPath, `enqueue skipped (lock busy) on ${event}: ${taskId}`);
    return { added: false, reason: 'lock busy' };
  }
  try {
    const entries = readQueue();
    if (entries.some((e) => e.taskId === taskId)) return { added: false, reason: 'already queued' };
    const entry = {
      id: crypto.randomUUID(),
      taskId,
      project: registered.repoRoot,
      // A question is never a node's work (node-claim.js), so it gets no node lane type: it would only be claimed and given back.
      laneTypes: laneTypesFor(premium).filter((t) => !(t === 'node' && rec !== null && rec.source === 'role_question')),
      size: 'normal',
      reason: `enqueued: ${event}`,
    };
    writeQueue([...entries, entry]);
    logLine(historyPath, `enqueued on ${event}: ${taskId} (${registered.label})`);
    return { added: true, entry };
  } finally {
    claim.releaseLock(fd, lockPath);
  }
}


// A dependency merged (event 4). Every task in the project's adhoc/ and pending/ whose dependsOn names mergedTaskId and whose dependsOn is now fully
// satisfied (task-sources.js isDependencySatisfied, the same rule the claim uses) gets its entry. Returns [{ taskId, added, reason }].
function enqueueReleasedDependents(mergedTaskId, project, opts = {}) {
  if (typeof mergedTaskId !== 'string' || !mergedTaskId.trim()) return [];
  if (switchedOff(opts.env)) return [];
  const registered = resolveRegisteredProject(project, opts);
  if (!registered) return [];
  const satisfied = opts.isDependencySatisfied || require('./task-sources.js').isDependencySatisfied;
  const results = [];
  for (const folder of ['adhoc', 'pending']) {
    const dir = path.join(registered.pipelineDir, 'queue', folder);
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { continue; }
    for (const name of names) {
      const rec = readRecord(path.join(dir, name));
      const deps = rec && Array.isArray(rec.dependsOn) ? rec.dependsOn : [];
      if (!deps.includes(mergedTaskId)) continue;
      const taskId = typeof rec.id === 'string' && rec.id ? rec.id : name.replace(/\.json$/, '');
      const r = enqueueTask(taskId, registered.repoRoot, { ...opts, isDependencySatisfied: satisfied, event: `dependency cleared (${mergedTaskId})` });
      results.push({ taskId, added: r.added, reason: r.reason });
    }
  }
  return results;
}

module.exports = { enqueueTask, enqueueReleasedDependents, resolveRegisteredProject, laneTypesFor };
