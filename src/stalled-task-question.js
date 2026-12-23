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

const CONSUMER = 'stalled-task-question';
const LOG_FILE = 'stalled-task-question.log.jsonl';
const KEY_REASON_CHARS = 200;
const HISTORY_LINES = 5;
const WAIT_FOLDERS = ['adhoc', 'pending', 'blocked', 'needs-clarification'];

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

  // Every skipped stall is written to the pipeline's dismissal log: the code, the reason's length and a hash of the full reason.
  function dismiss(pipelineDir, ev, code, reason) {
    const line = { at: new Date().toISOString(), taskId: ev.taskId, stage: ev.stage, code, reasonLength: reason.length, reasonSha256: sha256(reason) };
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

  // Handles one task_stalled event. true = asked or dismissed; false = not handled, so the pass is not committed.
  function handleStall(pipelineDir, ev) {
    const taskId = typeof ev.taskId === 'string' ? ev.taskId : '';
    const stage = typeof ev.stage === 'string' ? ev.stage : '';
    const reason = typeof ev.reason === 'string' ? ev.reason : '';
    if (!taskId) return true;
    const found = findTask(pipelineDir, taskId, stageFolders(stage));
    if (found.error) { log(`stalled-task-question: ${taskId} in ${pipelineDir} cannot be read: ${found.error}`); return false; }
    if (found.missing) { dismiss(pipelineDir, ev, 'record-missing', reason); return true; }
    const record = found.rec;
    const list = crit.readCriticalList(homeDir);
    const critical = crit.isCritical(record, list, { pipelineDir, cache: new Map() }) || listedTaskWaitsOn(pipelineDir, list, taskId);
    if (!critical) { dismiss(pipelineDir, ev, 'not-critical', reason); return true; }
    const key = stallKey(taskId, stage, reason);
    if (questions.listOpen({ pipelineDir: homeDir }).some((q) => String(q.body || '').split('\n').includes(key))) {
      dismiss(pipelineDir, ev, 'already-asked', reason);
      return true;
    }
    questions.fileQuestion({
      fromRole: 'overseer',
      title: `Stalled critical task: ${record.title || taskId}`,
      body: bodyOf(pipelineDir, taskId, stage, reason, record, key),
      stalledTask: { id: taskId, project: typeof ev.project === 'string' && ev.project ? ev.project : pipelineDir, stage, reason, critical: true },
    }, { pipelineDir: homeDir });
    return true;
  }

  // One pass: handle every task_stalled event, then commit the journal position only when every event was handled.
  function pass(pipelineDir) {
    const drained = events.drain(pipelineDir, CONSUMER, { fs });
    let allHandled = true;
    for (const ev of drained.events) {
      if (!ev || ev.type !== 'task_stalled') continue;
      let ok;
      try { ok = handleStall(pipelineDir, ev); } catch (e) {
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
