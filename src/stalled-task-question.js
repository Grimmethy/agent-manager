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

function oneLine(text) { return String(text == null ? '' : text).replace(/\s+/g, ' ').trim(); }

function stallKey(taskId, stage, reason) {
  return `Stall key: ${taskId} | ${stage} | ${oneLine(reason).slice(0, KEY_REASON_CHARS)}`;
}

function sha256(text) { return crypto.createHash('sha256').update(text).digest('hex'); }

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

  // The record of one task in the first of these folders that holds it: { rec } | { missing: true } | { error }.
  function findTask(pipelineDir, id, names) {
    let last = { missing: true };
    for (const name of names) {
      const r = readTask(fs, path.join(pipelineDir, 'queue', name, `${id}.json`));
      if (r.rec || r.error) return r;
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
    return { list, ids, slugs: new Set(list.filter((item) => item.type === 'feature').map((item) => item.id)) };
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

  function bodyOf(pipelineDir, taskId, stage, reason, record, key) {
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
    if (!Object.values(rules).some(Boolean)) {
      openNoNextStepCase(pipelineDir, taskId, stage, reason, record);
      dismiss(pipelineDir, ev, 'not-critical', reason, parent.notRead ? { ...rules, parentNotRead: parent.notRead } : rules);
      return true;
    }
    const key = stallKey(taskId, stage, reason);
    if (questions.listOpen({ pipelineDir: homeDir }).some((q) => String(q.body || '').split('\n').includes(key))) {
      dismiss(pipelineDir, ev, 'already-asked', reason);
      return true;
    }
    const body = bodyOf(pipelineDir, taskId, stage, reason, record, key);
    const stalledTask = { id: taskId, project: typeof ev.project === 'string' && ev.project ? ev.project : pipelineDir, stage, reason, critical: true };
    const waiting = findWaitingForTask(taskId);
    // A question no lane has started yet takes the new stall in place. One a lane holds gets a new question, as before.
    if (waiting && ['adhoc', 'pending', 'questions'].includes(waiting.folder)) {
      const r = questions.restall(waiting.id, { stage, reason }, body, { pipelineDir: homeDir });
      if (!r || !r.ok) {
        log(`stalled-task-question: ${waiting.id} for ${taskId} not restarted: ${r && r.reason ? r.reason : 'no result'}`);
        return false;
      }
      return true;
    }
    questions.fileQuestion({
      fromRole: 'overseer',
      title: `Stalled critical task: ${record.title || taskId}`,
      body,
      stalledTask,
    }, { pipelineDir: homeDir });
    return true;
  }

  // Handles one verdict_recorded event: a needs-work verdict, or a system hold, on a critical task (or one a critical task waits on) files one question for the dev manager. Merge verdicts and a person's hold are skipped. true = filed or skipped; false = not handled, so the pass is not committed.
  function handleVerdict(pipelineDir, ev, scope) {
    const verdict = typeof ev.verdict === 'string' ? ev.verdict : '';
    const source = typeof ev.source === 'string' ? ev.source : '';
    if (verdict !== 'needs-work' && !(verdict === 'hold' && !HUMAN_SOURCES.includes(source))) return true;
    const taskId = typeof ev.taskId === 'string' ? ev.taskId : '';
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
    const reason = oneLine(typeof ev.reason === 'string' && ev.reason ? ev.reason : `${verdict} verdict from ${source || 'unknown source'}`).slice(0, KEY_REASON_CHARS);
    const marker = `Verdict key sha256: ${sha256(`Verdict key: ${taskId} | ${head} | ${reason}`)}`;
    try {
      if (questions.listOpen({ pipelineDir: homeDir }).some((q) => String(q.body || '').split('\n').includes(marker))) return true;
      questions.fileQuestion({
        fromRole: 'overseer',
        title: `Verdict on critical task: ${found.rec.title || taskId}`,
        body: [`Task: ${taskId}`, `Project folder: ${pipelineDir}`, 'Stage: merge', `Verdict: ${verdict} (${source || 'unknown source'})`, `Branch: ${ev.branch || ''}`, `Reason: ${reason}`, marker].join('\n'),
      }, { pipelineDir: homeDir });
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
    stop() { for (const f of folders) closeWatcher(f); },
  };
}

module.exports = { start, stallKey };

if (require.main === module) {
  const s = start({});
  console.error(`stalled-task-question: watching ${s.folders.length} folder(s)`);
}
