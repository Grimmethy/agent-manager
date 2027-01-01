'use strict';

// stalled-task-question.js -- a listener for every registered project's pipeline. It turns a task_stalled event (written to queue-events/ by
// src/stall-announcer.js and src/dispatch-claim.js) into ONE question for the dev manager, when the stalled task is critical or a listed critical
// task waits on it. Triggers: fs.watch events on <pipelineDir>/queue-events/ and one pass at start. Nothing runs on a clock.
//
//   start({ projects, homeDir, fs, watch, events, critical, questions, log }) -> { folders, stop() }
//     projects default to listProjects() (src/chat-projects.js); homeDir defaults to AGENT_MANAGER_PIPELINE_DIR, else this checkout.
//   CLI: node src/stalled-task-question.js

const realFs = require('fs');
const crypto = require('crypto');
const path = require('path');
const queueEvents = require('./queue-events.js');
const { listProjects } = require('./chat-projects.js');
const criticalState = require('./critical-state.js');
const questionStore = require('./question.js');
const failureCase = require('./failure-case.js');
const { checkNextSteps } = require('./next-step-check.js');
const { readBaseSha } = require('./base-ref-sha.js');
const { taskIdOfBranch } = require('./branch-defect-readmit-sweep.js');
const { detectDefaultBranch } = require('./git-runner.js');
const { execFileSync, spawnSync } = require('child_process');
const { rankForTask } = require('./feature-rank.js');
const { onPieceFinished } = require('./manager-check.js');
const { closeSettled } = require('./question-settled.js');
const { fileDesignQuestion } = require('./design-question-file.js');
const { triageMode, isDesignPark } = require('./design-question-settle.js');

const CONSUMER = 'stalled-task-question';
// The general developer role (src/chain.js): holds a failure case when the stalled task has no entry developer.
const GENERAL_DEVELOPER = 'developer';
const NO_NEXT_STEP_REASON_CLASS = 'stalled-no-next-step';
const LOG_FILE = 'stalled-task-question.log.jsonl';
const KEY_REASON_CHARS = 200;
const HISTORY_LINES = 5;
const WAIT_FOLDERS = ['adhoc', 'pending', 'blocked', 'needs-clarification'];
const ALL_FOLDERS = ['adhoc', 'pending', 'blocked', 'needs-clarification', 'review', 'approved', 'coordinating', 'done'];
// Verdict sources that are a person's (src/queue-events.js and python/dashboard/branch_verdicts.py HUMAN_SOURCES); any other source is the system.
const HUMAN_SOURCES = ['chat', 'manual'];
// The dev manager's top-feature limit N: a non-critical stall of a task whose feature rank is <= N is asked about. Unset, empty, non-numeric or <= 0 means off.
const TOP_FEATURES_ENV = 'AGENT_MANAGER_DEV_MANAGER_TOP_FEATURES';

function readTask(fs, file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { return e.code === 'ENOENT' ? { missing: true } : { error: e.message }; }
  try {
    const rec = JSON.parse(raw);
    return rec && typeof rec === 'object' && !Array.isArray(rec) ? { rec } : { error: 'not a JSON object' };
  } catch (e) { return { error: e.message }; }
}

// The folders where a stall's record is looked up: its own stage folder, or adhoc and pending for any other stage.
function stageFolders(stage) {
  return stage === 'blocked' || stage === 'needs-clarification' ? [stage] : ['adhoc', 'pending'];
}

// The `at` of the record's last history entry that has a readable time, or null when there is none.
function lastHistoryAt(record) {
  const history = Array.isArray(record && record.history) ? record.history : [];
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const at = history[i] && history[i].at;
    if (typeof at === 'string' && Number.isFinite(Date.parse(at))) return at;
  }
  return null;
}

function oneLine(text) { return String(text == null ? '' : text).replace(/\s+/g, ' ').trim(); }

function stallKey(taskId, stage, reason) {
  return `Stall key: ${taskId} | ${stage} | ${oneLine(reason).slice(0, KEY_REASON_CHARS)}`;
}

function sha256(text) { return crypto.createHash('sha256').update(text).digest('hex'); }

// The next-step check (src/next-step-check.js) runs on each branch_merged event. It has its own consumer, so the stall consumer's position is unchanged.
const NEXT_STEP_CONSUMER = 'next-step-check';
const MERGED_TYPE = 'branch_merged';
const OPEN_FOLDERS = ['adhoc', 'pending', 'blocked', 'needs-clarification', 'awaiting-confirm', 'review', 'approved', 'coordinating'];
const nextStepSeen = new Set();

// The file's text at a commit: null when the commit has no such file; throws with baseUnreadable set when the commit cannot be read.
function gitFileAt(repoDir, sha, file) {
  try {
    return execFileSync('git', ['-C', repoDir, 'show', `${sha}:${file}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (e) {
    const commit = spawnSync('git', ['-C', repoDir, 'cat-file', '-e', `${sha}^{commit}`], { stdio: 'ignore' });
    if (commit.status === 0) return null;
    const err = new Error(`base commit ${sha} cannot be read: ${e.message}`);
    err.baseUnreadable = true;
    throw err;
  }
}

function safeSha(readSha, pipelineDir) {
  try { return readSha(pipelineDir) || null; } catch { return null; }
}

// The open tasks of a pipeline: { id, folder, dependsOn, rawText }.
function readOpenTasks(fs, pipelineDir) {
  const out = [];
  const allFolders = [...OPEN_FOLDERS];
  try {
    for (const lane of fs.readdirSync(path.join(pipelineDir, 'queue', 'drafting'))) allFolders.push(`drafting/${lane}`);
  } catch { /* no drafting lanes */ }
  for (const folder of allFolders) {
    const dir = path.join(pipelineDir, 'queue', folder);
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { names = []; }
    for (const n of names) {
      const r = readTask(fs, path.join(dir, n));
      if (!r.rec) continue;
      out.push({
        id: r.rec.id || path.basename(n, '.json'),
        folder,
        dependsOn: Array.isArray(r.rec.dependsOn) ? r.rec.dependsOn : [],
        rawText: String((r.rec.promptContext && r.rec.promptContext.rawText) || r.rec.rawText || ''),
      });
    }
  }
  return out;
}

function logBaseUnreadable(fs, pipelineDir, log, mergedTask, dependentTask, reason) {
  const line = { at: new Date().toISOString(), mergedTask, dependentTask, reason };
  try {
    fs.appendFileSync(path.join(pipelineDir, LOG_FILE), `${JSON.stringify(line)}\n`);
  } catch (e) {
    log(`stalled-task-question: could not write ${LOG_FILE} in ${pipelineDir}: ${e.message}`);
  }
}

// The repoRoot of the project entry whose pipelineDir is this one; null when no entry matches.
function repoRootFor(pipelineDir, projects) {
  const want = path.resolve(pipelineDir);
  const entry = (projects || []).find((p) => p && typeof p.pipelineDir === 'string' && path.resolve(p.pipelineDir) === want);
  return entry ? entry.repoRoot : null;
}

// Events that could not be checked, keyed by pipeline and event. The first failure keeps the saved position (the event is tried again on the next pass); a second failure is answered below.
const uncheckedOnce = new Map();

// Answers one event that could not be checked. First time: logs that the position is not moved, returns false (not handled). A second time: gives each dependent one task_stalled event 'next step not checked: <why>' and returns true (the position moves on).
function notChecked(events, pipelineDir, ev, eventId, mergedTask, dependents, why, log) {
  const key = `${pipelineDir}|${eventId}`;
  if (!uncheckedOnce.has(key)) {
    uncheckedOnce.set(key, why);
    log(`stalled-task-question: next-step check of ${mergedTask} in ${pipelineDir} not done (${why}); the saved position is not moved, so the next branch_merged event checks it again`);
    return false;
  }
  uncheckedOnce.delete(key);
  for (const dep of dependents) {
    const stage = ['blocked', 'needs-clarification'].includes(dep.folder) ? dep.folder : 'pending';
    events.append(pipelineDir, { type: 'task_stalled', taskId: dep.id, stage, reason: `next step not checked: ${why}`, since: ev.at || null });
  }
  log(`stalled-task-question: next-step check of ${mergedTask} in ${pipelineDir} not done a second time (${why}); ${dependents.length} dependent(s) got a task_stalled event and the position moves on`);
  return true;
}

// One pass over the branch_merged events. For each event: runs checkNextSteps for the merged task against the base branch and appends one task_stalled event per new finding for the dependent task. A base that cannot be read writes no stall and one log line. Commits only when every event was handled. Returns true when committed.
function pass(pipelineDir, deps = {}) {
  const events = deps.events || queueEvents;
  const fs = deps.fs || realFs;
  const log = deps.log || ((m) => console.error(m));
  const check = deps.checkNextSteps || checkNextSteps;
  const chainOrder = Array.isArray(deps.chainOrder) ? deps.chainOrder : [];
  const projects = deps.projects || listProjects();
  const repoRoot = deps.repoRoot || repoRootFor(pipelineDir, projects);
  // No project entry (repoRoot null): each event is answered through notChecked below, never silently skipped.
  const noEntryWhy = repoRoot ? null : `no registered project has pipelineDir ${pipelineDir}`;
  let baseBranch = deps.baseBranch;
  if (!baseBranch && repoRoot) { try { baseBranch = detectDefaultBranch(repoRoot); } catch { baseBranch = null; } }
  const readSha = deps.readBaseSha || (() => (repoRoot && baseBranch ? readBaseSha(repoRoot, baseBranch) : null));
  const readFileAt = deps.readBaseFileAt || ((sha, file) => gitFileAt(repoRoot, sha, file));
  // No saved position yet: this pass only saves where the journal stands, so old events are not checked against the base.
  const firstRun = !fs.existsSync(path.join(pipelineDir, 'queue-events', 'positions', `${NEXT_STEP_CONSUMER}.json`));
  const drained = events.drain(pipelineDir, NEXT_STEP_CONSUMER, { fs });
  if (firstRun) { drained.commit(); return true; }
  let allHandled = true;
  for (const ev of drained.events) {
    if (!ev || ev.type !== MERGED_TYPE) continue;
    const mergedTask = typeof ev.taskId === 'string' ? ev.taskId : '';
    if (!mergedTask) continue;
    const eventId = `${ev.at || ''}|${mergedTask}`;
    // The manager check of the finished piece (src/manager-check.js). A failure is answered through deps.onCheckFailed; the next-step check below runs either way.
    try {
      onPieceFinished({ pipelineDir, taskId: mergedTask, fs });
    } catch (e) {
      log(`stalled-task-question: manager check of ${mergedTask} in ${pipelineDir} failed: ${e.message}`);
      if (deps.onCheckFailed) {
        try {
          deps.onCheckFailed({ pipelineDir, taskId: mergedTask, error: e });
        } catch (callbackError) {
          log(`stalled-task-question: manager check failure of ${mergedTask} in ${pipelineDir} not filed: ${callbackError.message}`);
          allHandled = false;
        }
      }
    }
    try {
      const openTasks = readOpenTasks(fs, pipelineDir);
      const dependents = openTasks.filter((t) => t.dependsOn.includes(mergedTask));
      if (!dependents.length) continue;
      let findings = null;
      const sha = safeSha(readSha, pipelineDir);
      if (sha) {
        try {
          findings = check({
            mergedTask,
            openTasks,
            chainOrder,
            baseHas: (p) => readFileAt(sha, p) !== null,
            readBaseFile: (p) => { const t = readFileAt(sha, p); return t === null ? '' : t; },
          });
        } catch (e) {
          if (!e.baseUnreadable) throw e;
        }
      }
      if (findings === null) {
        if (!notChecked(events, pipelineDir, ev, eventId, mergedTask, dependents, noEntryWhy || 'base branch cannot be read', log)) allHandled = false;
        continue;
      }
      uncheckedOnce.delete(`${pipelineDir}|${eventId}`);
      for (const finding of findings) {
        const dep = dependents.find((t) => finding.startsWith(`${t.id}: `));
        if (!dep) { log(`stalled-task-question: finding of ${mergedTask} names no dependent: ${finding}`); continue; }
        const key = `${pipelineDir}|${eventId}|${dep.id}|${finding}`;
        if (nextStepSeen.has(key)) continue;
        const stage = ['blocked', 'needs-clarification'].includes(dep.folder) ? dep.folder : 'pending';
        events.append(pipelineDir, { type: 'task_stalled', taskId: dep.id, stage, reason: finding, since: ev.at || null });
        nextStepSeen.add(key);
      }
    } catch (e) {
      log(`stalled-task-question: next-step check of ${mergedTask} in ${pipelineDir}: ${e.message}`);
      allHandled = false;
    }
  }
  if (allHandled) drained.commit();
  return allHandled;
}

// Runs the next-step pass; a failure is logged, and the event stays unhandled for the next drain.
function runNextSteps(pipelineDir, deps) {
  try { pass(pipelineDir, deps); } catch (e) { deps.log(`stalled-task-question: next-step pass in ${pipelineDir}: ${e.message}`); }
}

function start(opts = {}) {
  const fs = opts.fs || realFs;
  const watch = opts.watch || ((dir, cb) => fs.watch(dir, cb));
  const events = opts.events || queueEvents;
  const crit = opts.critical || criticalState;
  const questions = opts.questions || questionStore;
  const log = opts.log || ((m) => console.error(m));
  const projects = opts.projects || listProjects();
  const homeDir = opts.homeDir || process.env.AGENT_MANAGER_PIPELINE_DIR || path.join(__dirname, '..');
  const folders = [];
  const seenPipelines = new Set();
  // Settling of filed questions runs after the pass (the checks are async); one attempt per event.
  const pendingSettles = new Set();
  const settleAttempted = new Set();
  // The rank reader: feature-rank.js rankForTask unless a test injects one (opts.rankForTask).
  const rankOf = opts.rankForTask || rankForTask;
  let topFeatureSettingLogged = false;
  // The top-feature limit N, read once per pass (criticalScope runs once per pass). opts.topFeatures wins over the environment. 0 = off.
  function topFeatureLimit() {
    const raw = opts.topFeatures !== undefined ? opts.topFeatures : process.env[TOP_FEATURES_ENV];
    const s = String(raw == null ? '' : raw).trim();
    if (!s) return 0;
    const n = Number(s);
    if (Number.isFinite(n) && n > 0) return n;
    if (!topFeatureSettingLogged) {
      topFeatureSettingLogged = true;
      log(`stalled-task-question: ${TOP_FEATURES_ENV} is not a positive number (${s}); top-feature questions are off`);
    }
    return 0;
  }
  // The rank of the task's feature, read the way next-claimable-task.js calls rankForTask: { state: 'read', rank } | { state: 'unknown' } | { state: 'threw', error }.
  function topFeatureRank(pipelineDir, record) {
    try {
      const rank = rankOf(record, undefined, { pipelineDir, cache: new Map() });
      return typeof rank === 'number' ? { state: 'read', rank } : { state: 'unknown' };
    } catch (e) {
      return { state: 'threw', error: (e && e.message) || String(e) };
    }
  }

  // The record of one task in the first of these folders that holds it: { rec } | { missing: true } | { error }.
  function findTask(pipelineDir, id, names) {
    let last = { missing: true };
    for (const name of names) {
      const r = readTask(fs, path.join(pipelineDir, 'queue', name, `${id}.json`));
      if (r.rec) return { ...r, folder: name };
      if (r.error) return r;
      last = r;
    }
    return last;
  }

  // The ids of the tasks in adhoc and pending whose dependsOn names this task.
  function waitingOn(pipelineDir, taskId) {
    const ids = [];
    for (const name of ['adhoc', 'pending']) {
      const dir = path.join(pipelineDir, 'queue', name);
      let names = [];
      try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { names = []; }
      for (const n of names) {
        const r = readTask(fs, path.join(dir, n));
        if (r.rec && Array.isArray(r.rec.dependsOn) && r.rec.dependsOn.includes(taskId)) ids.push(r.rec.id || path.basename(n, '.json'));
      }
    }
    return ids;
  }

  // True when a listed task waits on taskId through dependsOn, followed transitively, each id visited once.
  function listedTaskWaitsOn(pipelineDir, list, taskId) {
    const starts = list.filter((item) => item.type === 'task').map((item) => item.id);
    const visited = new Set(starts);
    const queue = [...starts];
    while (queue.length) {
      const id = queue.shift();
      const r = findTask(pipelineDir, id, WAIT_FOLDERS);
      if (!r.rec || !Array.isArray(r.rec.dependsOn)) continue;
      for (const dep of r.rec.dependsOn) {
        if (dep === taskId) return true;
        if (!visited.has(dep)) { visited.add(dep); queue.push(dep); }
      }
    }
    return false;
  }

  // The Feature Forge folder, found the way critical-state.js's featureFinished finds it; null when it cannot be found.
  function featuresFolder() {
    try {
      let projects = [];
      try { projects = require('./pool-projects.js').registeredProjects(); } catch { /* only the environment is used */ }
      return require('./work-queue-data.js').featuresDir(process.env, projects);
    } catch { return null; }
  }

  // The task ids that the open items of one feature's checklist link (`- [ ] FF-n ... <!-- task: <id> -->`). A checklist that cannot be read is logged and gives none.
  function checklistTaskIds(dir, slug) {
    let text;
    try {
      if (!dir) throw new Error('no features folder');
      text = fs.readFileSync(path.join(dir, slug, 'checklist.md'), 'utf8');
    } catch (e) {
      log(`stalled-task-question: checklist of feature ${slug} cannot be read (${e.message}); its open items are not used`);
      return [];
    }
    return Array.from(text.matchAll(/^- \[ \][^\n]*<!-- task: ([A-Za-z0-9._-]+)/gm), (m) => m[1]);
  }

  // The ids a record names as blocked: its blocks and friction.blocks, each a string or a list of strings.
  function namedBlocks(record) {
    const out = [];
    for (const v of [record.blocks, record.friction && record.friction.blocks]) {
      for (const x of (Array.isArray(v) ? v : [v])) if (typeof x === 'string' && x.trim()) out.push(x.trim());
    }
    return out;
  }

  // Follows promptContext.decomposedFrom upward from the record, each id once. named: a parent names a listed id or feature in its blocks, or is itself listed. notRead: the first parent id that cannot be read. Never throws.
  function namedByParent(pipelineDir, record, scope) {
    const seen = new Set(typeof record.id === 'string' ? [record.id] : []);
    const link = (r) => (r && r.promptContext && typeof r.promptContext.decomposedFrom === 'string' ? r.promptContext.decomposedFrom : '');
    let next = link(record);
    try {
      while (next && !seen.has(next)) {
        seen.add(next);
        const r = findTask(pipelineDir, next, ALL_FOLDERS);
        if (!r.rec) return { named: false, notRead: next };
        if (namedBlocks(r.rec).some((n) => scope.ids.has(n) || scope.slugs.has(n)) || scope.ids.has(next)) return { named: true, notRead: null };
        next = link(r.rec);
      }
    } catch (e) {
      return { named: false, notRead: next || null };
    }
    return { named: false, notRead: null };
  }

  // Built once per pass that has stall events: the listed items, the critical task ids (every listed task, the checklist-linked ids of every listed feature, and everything reached from those by dependsOn) and the listed feature slugs.
  function criticalScope(pipelineDir) {
    const list = crit.readCriticalList(homeDir);
    const dir = featuresFolder();
    const ids = new Set(list.filter((item) => item.type === 'task').map((item) => item.id));
    for (const item of list) {
      if (item.type === 'feature') for (const id of checklistTaskIds(dir, item.id)) ids.add(id);
    }
    const queue = [...ids];
    while (queue.length) {
      const r = findTask(pipelineDir, queue.shift(), ALL_FOLDERS);
      if (!r.rec || !Array.isArray(r.rec.dependsOn)) continue;
      for (const dep of r.rec.dependsOn) {
        if (typeof dep === 'string' && dep && !ids.has(dep)) { ids.add(dep); queue.push(dep); }
      }
    }
    return { list, ids, slugs: new Set(list.filter((item) => item.type === 'feature').map((item) => item.id)), topN: topFeatureLimit() };
  }

  // Every skipped stall is written to the pipeline's dismissal log: the code, the reason's length, a hash of the full reason and, for a not-critical stall, the rules checked.
  function dismiss(pipelineDir, ev, code, reason, rules) {
    const line = { at: new Date().toISOString(), taskId: ev.taskId, stage: ev.stage, code, reasonLength: reason.length, reasonSha256: sha256(reason), ...(rules ? { rules } : {}) };
    try {
      fs.appendFileSync(path.join(pipelineDir, LOG_FILE), `${JSON.stringify(line)}\n`);
    } catch (e) {
      log(`stalled-task-question: could not write ${LOG_FILE} in ${pipelineDir}: ${e.message}`);
    }
  }

  function bodyOf(pipelineDir, taskId, stage, reason, record, key, fromTask) {
    // Paths the plan does not name, only the task text does (plan-target-guard.js fromTask). Missing or malformed: no line.
    const taskOnly = Array.isArray(fromTask) ? fromTask.filter((p) => typeof p === 'string' && p) : [];
    const history = Array.isArray(record.history) ? record.history.slice(-HISTORY_LINES) : [];
    const waiting = waitingOn(pipelineDir, taskId);
    return [
      `Task: ${taskId}`,
      `Project folder: ${pipelineDir}`,
      `Stage: ${stage}`,
      `Reason: ${reason}`,
      'History (last five):',
      ...history.map((h) => `- ${h.at || ''} | ${h.stage || ''} | ${oneLine(h.detail || '')}`),
      `Tasks waiting on this task: ${waiting.length ? waiting.join(', ') : 'none'}`,
      ...(taskOnly.length ? [`These file names stand only in the task text, not in the plan: ${taskOnly.join(', ')}`] : []),
      key,
    ].join('\n');
  }

  // A stalled non-critical task with no retry or upgrade queued opens one failure case for its holder. A repeat of the same task, stage and reason opens none.
  function openNoNextStepCase(pipelineDir, taskId, stage, reason, record) {
    if (findTask(pipelineDir, taskId, ['adhoc', 'pending']).rec) return 'retry-queued';
    try {
      const repeat = failureCase.listFailureCases(pipelineDir).some((c) => c.taskId === taskId && c.stage === stage && c.reasonClass === NO_NEXT_STEP_REASON_CLASS);
      if (repeat) return 'case-already-open';
      failureCase.openFailureCase(pipelineDir, { taskId, stage, reasonClass: NO_NEXT_STEP_REASON_CLASS, entry: record, fallbackDeveloper: GENERAL_DEVELOPER });
      return 'case-opened';
    } catch (e) {
      log(`stalled-task-question: failure case for ${taskId} in ${pipelineDir} not opened: ${e.message}`);
      return 'case-failed';
    }
  }

  // The open question that waits on taskId and carries its stalledTask, as { id, folder, stalledTask }, or null. Two or more matches are logged and give null.
  // A question a lane holds is listed as folder 'working'. An answered question that is undelivered is skipped.
  function findWaitingForTask(taskId) {
    const matches = questions.listOpen({ pipelineDir: homeDir })
      .filter((q) => !q.unreadable && !q.undelivered && q.stalledTask && q.stalledTask.id === taskId)
      .map((q) => ({ id: q.id, folder: q.where, stalledTask: q.stalledTask }));
    if (matches.length > 1) {
      log(`stalled-task-question: ${matches.length} open questions wait on ${taskId} (${matches.map((m) => m.id).join(', ')}); a new one is filed`);
      return null;
    }
    return matches[0] || null;
  }

  // The open question file that no lane holds, as { file, record }; null when it is gone or a lane holds it (a file in drafting/).
  function readUnclaimedQuestion(id) {
    const queue = path.join(homeDir, 'queue');
    let lanes = [];
    try { lanes = fs.readdirSync(path.join(queue, 'drafting')); } catch { lanes = []; }
    for (const lane of lanes) {
      if (fs.existsSync(path.join(queue, 'drafting', lane, `${id}.json`))) return null;
    }
    for (const dir of ['adhoc', 'pending', 'questions']) {
      const file = path.join(queue, dir, `${id}.json`);
      const r = readTask(fs, file);
      if (r.rec && r.rec.question) return { file, record: r.rec };
    }
    return null;
  }

  // The same nothing-to-do check handleQuestion (src/question-handler.js) makes: answered, held by the owner, or no longer waiting.
  function nothingToDo(record) {
    const q = record.question;
    return q.state === 'answered' || q.holder === 'owner' || q.state !== 'waiting';
  }

  // After a question is filed or restarted: the moved-on check, then the plain rules. A settled question is saved where its new state belongs.
  // One attempt per event: any failure is logged and the question is left waiting for a lane, unchanged on disk.
  async function settleFiled(pipelineDir, ev, id) {
    const key = `${pipelineDir}|${JSON.stringify(ev)}`;
    if (settleAttempted.has(key)) return;
    settleAttempted.add(key);
    const open = readUnclaimedQuestion(id);
    if (!open || nothingToDo(open.record)) return;
    const record = open.record;
    const stalled = record.question.stalledTask;
    if (!stalled) return;
    let failed = null;
    try {
      const handler = require('./question-handler.js');
      const takeIt = opts.takeAction || require('./manager-action.js').takeAction;
      const ctx = {
        pipelineDir: homeDir,
        projects,
        takeAction: async (...args) => {
          let r;
          try { r = await takeIt(...args); } catch (e) { failed = (e && e.message) || String(e); throw e; }
          if ((!r || r.ok !== true) && !(r && r.movedOn === true)) failed = (r && r.reason) || 'refused';
          return r;
        },
        ...(opts.find ? { find: opts.find } : {}),
        ...(opts.actionRoutes ? { actionRoutes: opts.actionRoutes } : {}),
        ...(opts.ruleFacts ? { ruleFacts: opts.ruleFacts } : {}),
      };
      const out = {};
      let result = await handler.settleMovedOn(record.question, record, ctx, out);
      if (result === 'pending') {
        const same = (a, b) => Boolean(a) && Boolean(b) && path.resolve(a) === path.resolve(b);
        const project = projects.find((p) => p && (same(p.pipelineDir, stalled.project) || same(p.repoRoot, stalled.project)));
        if (!project) return;
        result = await handler.settleStalledByRule(record, stalled, ctx, project);
      }
      if (failed !== null) {
        log(`stalled-task-question: ${id} for ${stalled.id}: the rule action failed (${failed}); the question waits for a lane`);
        return;
      }
      if (result !== 'closed') return;
    } catch (e) {
      log(`stalled-task-question: ${id} for ${stalled.id}: settling failed (${(e && e.message) || e}); the question waits for a lane`);
      return;
    }
    // A lane may have claimed it while the checks ran: then the lane's copy stands.
    const again = readUnclaimedQuestion(id);
    if (!again || nothingToDo(again.record)) {
      log(`stalled-task-question: ${id} was claimed or answered while it was settled; left as the lane has it`);
      return;
    }
    (questions.place || questionStore.place)(homeDir, record, open.file, { pipelineDir: homeDir });
  }

  function settleSoon(pipelineDir, ev, id) {
    if (typeof id !== 'string' || !id) return;
    const p = settleFiled(pipelineDir, ev, id)
      .catch((e) => log(`stalled-task-question: ${id}: settling failed (${(e && e.message) || e}); the question waits for a lane`))
      .then(() => { pendingSettles.delete(p); });
    pendingSettles.add(p);
  }

  // Handles one task_stalled event. true = asked or dismissed; false = not handled, so the pass is not committed.
  function handleStall(pipelineDir, ev, scope) {
    const taskId = typeof ev.taskId === 'string' ? ev.taskId : '';
    const stage = typeof ev.stage === 'string' ? ev.stage : '';
    const reason = typeof ev.reason === 'string' ? ev.reason : '';
    if (!taskId) return true;
    const found = findTask(pipelineDir, taskId, stageFolders(stage));
    if (found.error) { log(`stalled-task-question: ${taskId} in ${pipelineDir} cannot be read: ${found.error}`); return false; }
    if (found.missing) { dismiss(pipelineDir, ev, 'record-missing', reason); return true; }
    const record = found.rec;
    const list = scope.list;
    const parent = namedByParent(pipelineDir, record, scope);
    const rules = {
      isCritical: crit.isCritical(record, list, { pipelineDir, cache: new Map() }),
      listedTaskWaits: listedTaskWaitsOn(pipelineDir, list, taskId),
      inCriticalSet: scope.ids.has(taskId),
      namedByBlocks: namedBlocks(record).some((n) => scope.ids.has(n) || scope.slugs.has(n)),
      namedByParent: parent.named,
    };
    // The sixth rule, only when no critical rule fired and the setting is on: the feature's rank is within N. The rank is read only here.
    let top = null;
    if (!Object.values(rules).some(Boolean) && scope.topN > 0) {
      const read = topFeatureRank(pipelineDir, record);
      if (read.state === 'read' && read.rank <= scope.topN) top = { rank: read.rank };
      else if (read.state !== 'read') {
        dismiss(pipelineDir, ev, read.state === 'threw' ? 'top-feature-rank-threw' : 'top-feature-rank-unreadable', reason, read.error ? { ...rules, error: read.error } : rules);
        return true;
      }
    }
    if (!top && !Object.values(rules).some(Boolean)) {
      openNoNextStepCase(pipelineDir, taskId, stage, reason, record);
      if (triageMode() !== 'off' && stage === 'needs-clarification' && isDesignPark(record)) {
        // One question per parked task: one that waits or that a lane holds is enough.
        if (questions.listOpen({ pipelineDir: homeDir }).some((q) => q.stalledTask && q.stalledTask.id === taskId)) { dismiss(pipelineDir, ev, 'already-asked', reason); return true; }
        const filed = fileDesignQuestion({
          stalledTask: { id: taskId, project: pipelineDir, stage, reason, designQuestion: true, folder: found.folder, lastHistoryAt: lastHistoryAt(record) },
          blockerType: 'design-question',
          dirs: homeDir,
        });
        if (!filed.ok) log(`stalled-task-question: design question for ${taskId} in ${pipelineDir} not filed: ${filed.error}`);
        return filed.ok;
      }
      dismiss(pipelineDir, ev, 'not-critical', reason, parent.notRead ? { ...rules, parentNotRead: parent.notRead } : rules);
      return true;
    }
    // A top-only question has its own dedupe key, so it never blocks, or is blocked by, a critical question for the same stall.
    const key = top ? `${stallKey(taskId, stage, reason)} | top-feature` : stallKey(taskId, stage, reason);
    if (questions.listOpen({ pipelineDir: homeDir }).some((q) => String(q.body || '').split('\n').includes(key))) {
      dismiss(pipelineDir, ev, 'already-asked', reason);
      return true;
    }
    const body = bodyOf(pipelineDir, taskId, stage, reason, record, key, ev.fromTask);
    // The task as it stands when asked: its folder and the time of its last dated history entry (null when it has none). The claim compares them.
    const snapshot = { folder: found.folder, lastHistoryAt: lastHistoryAt(record) };
    const flag = top ? { topFeature: true, rank: top.rank } : { critical: true };
    const stalledTask = { id: taskId, project: typeof ev.project === 'string' && ev.project ? ev.project : pipelineDir, stage, reason, ...flag, ...snapshot };
    const waiting = findWaitingForTask(taskId);
    // A question no lane has started yet takes the new stall in place. One a lane holds gets a new question, as before.
    if (waiting && ['adhoc', 'pending', 'questions'].includes(waiting.folder)) {
      const r = questions.restall(waiting.id, { stage, reason, ...snapshot }, body, { pipelineDir: homeDir });
      if (!r || !r.ok) {
        log(`stalled-task-question: ${waiting.id} for ${taskId} not restarted: ${r && r.reason ? r.reason : 'no result'}`);
        return false;
      }
      settleSoon(pipelineDir, ev, waiting.id);
      return true;
    }
    const filedQuestion = questions.fileQuestion({
      fromRole: 'overseer',
      title: `${top ? 'Stalled top-feature task' : 'Stalled critical task'}: ${record.title || taskId}`,
      body,
      stalledTask,
    }, { pipelineDir: homeDir, stalledTask: { id: taskId, project: pipelineDir } });
    settleSoon(pipelineDir, ev, filedQuestion && filedQuestion.id);
    return true;
  }

  // The first reason recorded with a verdict, from queue/branch-verdicts.json; '' when the file, the branch or the head is not there (the question then names the verdict and its source only).
  function recordedReason(pipelineDir, branch, head) {
    try {
      const all = JSON.parse(fs.readFileSync(path.join(pipelineDir, 'queue', 'branch-verdicts.json'), 'utf8'));
      const entry = ((all.verdicts || all)[branch] || {})[head];
      return String((entry && Array.isArray(entry.reasons) && entry.reasons[0]) || '');
    } catch { return ''; }
  }

  // Handles one verdict_recorded event: a needs-work verdict, or a system hold, on a critical task (or one a critical task waits on) files one question for the dev manager. Merge verdicts and a person's hold are skipped. true = filed or skipped; false = not handled, so the pass is not committed.
  function handleVerdict(pipelineDir, ev, scope) {
    const verdict = typeof ev.verdict === 'string' ? ev.verdict : '';
    const source = typeof ev.source === 'string' ? ev.source : '';
    if (verdict !== 'needs-work' && !(verdict === 'hold' && !HUMAN_SOURCES.includes(source))) return true;
    if (ev.refused === true) return true;   // the writer refused it: nothing was recorded
    // The writer (python/dashboard/branch_verdicts.py) names the branch and leaves taskId null; the branch is agent/<task id>.
    const taskId = typeof ev.taskId === 'string' && ev.taskId ? ev.taskId : taskIdOfBranch(typeof ev.branch === 'string' ? ev.branch : '');
    if (!taskId) return true;
    const found = findTask(pipelineDir, taskId, ALL_FOLDERS);
    if (found.error) { log(`stalled-task-question: verdict on ${taskId} in ${pipelineDir} cannot be read: ${found.error}`); return false; }
    if (found.missing) return true;
    const ctx = () => ({ pipelineDir, cache: new Map() });
    const critical = crit.isCritical(found.rec, scope.list, ctx()) || waitingOn(pipelineDir, taskId).some((id) => {
      const r = findTask(pipelineDir, id, ['adhoc', 'pending']);
      return !!r.rec && crit.isCritical(r.rec, scope.list, ctx());
    });
    if (!critical) return true;
    const head = typeof ev.sha === 'string' ? ev.sha : '';
    const reason = oneLine(typeof ev.reason === 'string' && ev.reason ? ev.reason : recordedReason(pipelineDir, ev.branch, head) || `${verdict} verdict from ${source || 'unknown source'}`).slice(0, KEY_REASON_CHARS);
    const marker = `Verdict key sha256: ${sha256(`Verdict key: ${taskId} | ${head} | ${reason}`)}`;
    try {
      if (questions.listOpen({ pipelineDir: homeDir }).some((q) => String(q.body || '').split('\n').includes(marker))) return true;
      questions.fileQuestion({
        fromRole: 'overseer',
        title: `Verdict on critical task: ${found.rec.title || taskId}`,
        body: [`Task: ${taskId}`, `Project folder: ${pipelineDir}`, 'Stage: merge', `Verdict: ${verdict} (${source || 'unknown source'})`, `Branch: ${ev.branch || ''}`, `Reason: ${reason}`, marker].join('\n'),
      }, { pipelineDir: homeDir, stalledTask: { id: taskId, project: pipelineDir } });
      return true;
    } catch (e) {
      log(`stalled-task-question: verdict question for ${taskId} in ${pipelineDir} not filed: ${e.message}`);
      return false;
    }
  }

  // One pass: handle every task_stalled and verdict_recorded event, then commit the journal position only when every event was handled.
  function pass(pipelineDir) {
    const drained = events.drain(pipelineDir, CONSUMER, { fs });
    let allHandled = true;
    let scope = null;
    for (const ev of drained.events) {
      if (!ev || (ev.type !== 'task_stalled' && ev.type !== 'verdict_recorded')) continue;
      let ok;
      try {
        if (!scope) scope = criticalScope(pipelineDir);
        ok = ev.type === 'verdict_recorded' ? handleVerdict(pipelineDir, ev, scope) : handleStall(pipelineDir, ev, scope);
      } catch (e) {
        log(`stalled-task-question: ${pipelineDir}: ${ev.taskId}: ${e.message}`);
        ok = false;
      }
      if (!ok) allHandled = false;
    }
    if (allHandled) drained.commit();
    runNextSteps(pipelineDir, { events, fs, log, onCheckFailed });
    try { closeSettled(homeDir, { fs, log }); } catch (e) { log(`stalled-task-question: ended questions not closed: ${e.message}`); }
  }

  // P-4: a failed manager check files one question for the dev manager. The marker names the task and the error, so the same failure while its question is open files nothing more.
  function onCheckFailed({ pipelineDir, taskId, error }) {
    const message = oneLine(error && error.message ? error.message : error);
    const marker = `Manager check key: ${taskId} | ${message}`;
    if (questions.listOpen({ pipelineDir: homeDir }).some((q) => String(q.body || '').split('\n').includes(marker))) return;
    const body = [`Task: ${taskId}`, `Project folder: ${pipelineDir}`, `Error: ${message}`, marker].join('\n');
    questions.fileQuestion({ fromRole: 'overseer', title: `Manager check failed: ${taskId}`, body }, { pipelineDir: homeDir });
  }

  function closeWatcher(folder) {
    try { if (folder.watcher && typeof folder.watcher.close === 'function') folder.watcher.close(); } catch { /* already closed */ }
    folder.watcher = null;
  }

  function arm(pipelineDir) {
    const dir = path.join(pipelineDir, 'queue-events');
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {
      log(`stalled-task-question: could not create ${dir}: ${e.message}`);
      return;
    }
    const folder = { pipelineDir, dir, watcher: null };
    folders.push(folder);
    try { pass(pipelineDir); } catch (e) { log(`stalled-task-question: ${pipelineDir}: ${e.message}`); }
    try {
      folder.watcher = watch(dir, () => {
        try { pass(pipelineDir); } catch (e) { log(`stalled-task-question: ${pipelineDir}: ${e.message}`); }
      });
      if (folder.watcher && typeof folder.watcher.on === 'function') {
        folder.watcher.on('error', (e) => {
          log(`stalled-task-question: watch on ${dir} failed (${e.message}); it is set up again on the next start`);
          closeWatcher(folder);
        });
      }
    } catch (e) {
      log(`stalled-task-question: could not watch ${dir}: ${e.message}`);
    }
  }

  for (const p of projects) {
    const pipelineDir = p && p.pipelineDir;
    if (!pipelineDir || seenPipelines.has(pipelineDir)) continue;
    seenPipelines.add(pipelineDir);
    arm(pipelineDir);
  }

  return {
    folders,
    // Resolves when every settle started so far has finished (for tests and a clean stop).
    async settled() { while (pendingSettles.size) await Promise.all([...pendingSettles]); },
    stop() { for (const f of folders) closeWatcher(f); },
  };
}

module.exports = { start, stallKey, pass, lastHistoryAt };

if (require.main === module) {
  const s = start({});
  require('./exit-on-new-code.js').exitOnNewCode({ name: 'stalled-task-question' });
  console.error(`stalled-task-question: watching ${s.folders.length} folder(s)`);
}
