'use strict';

// stall-announcer.js -- one listener for every registered project's pipeline. An fs.watch on queue/blocked and on queue/needs-clarification:
// when a record APPEARS in one of them, one task_stalled event is appended to that pipeline's journal (src/queue-events.js append).
// No writer is changed: a shell mv, a queue-owner move and a sweep's direct write all land in the same watched folder.
// The triggers are fs.watch events and one catch-up pass at start. Nothing runs on a schedule.
//
//   start({ projects, fs, watch, events, log }) -> { folders, stop() }
//     projects default to listProjects() (src/chat-projects.js); fs, watch, events and log are injectable for tests.
//   CLI: node src/stall-announcer.js      (started once by scripts/queue-watcher.sh through start_singleton_bg)
//
// Per folder: a record that appears is announced once. A rewrite in place is not announced (it is already known). A record that leaves is
// forgotten, so one that comes back is announced again. A half-written file is not remembered, so its next change event reads it again.
// A journal write that fails is logged and the record is tried again on its next event. A watch error is logged and that folder's watch is
// closed; it is set up again on the next watchdog start. At start, records whose mtime is newer than the newest task_stalled event in the
// journal are announced; with no such event yet, nothing old is announced.

const realFs = require('fs');
const path = require('path');
const queueEvents = require('./queue-events.js');
const { listProjects } = require('./chat-projects.js');

const STAGES = ['blocked', 'needs-clarification'];
const MAX_REASON_CHARS = 1000;

function readRecord(fs, file) {
  try {
    const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
    return rec && typeof rec === 'object' && !Array.isArray(rec) ? rec : null;
  } catch { return null; }
}

// blockedReason for a blocked record. For a needs-clarification record: needsClarification.reason, then ': ' and
// needsClarification.openQuestions (a list of strings is joined with '; '; either alone when only one is there); failing both, needsClarification.question or the plain
// string needsClarification. Cut to MAX_REASON_CHARS. null when there is no usable text (announce then says so in words).
function reasonOf(stage, rec) {
  if (stage === 'blocked') {
    return typeof rec.blockedReason === 'string' ? rec.blockedReason.slice(0, MAX_REASON_CHARS) : null;
  }
  const q = rec.needsClarification;
  const str = (v) => (typeof v === 'string' && v.trim() ? v : null);
  let text = null;
  if (typeof q === 'string') {
    text = str(q);
  } else if (q && typeof q === 'object') {
    const oq = Array.isArray(q.openQuestions) ? (q.openQuestions.map((x) => str(x)).filter(Boolean).join('; ') || null) : str(q.openQuestions);
    const parts = [str(q.reason), oq].filter(Boolean);
    text = parts.length ? parts.join(': ') : str(q.question);
  }
  return text ? text.slice(0, MAX_REASON_CHARS) : null;
}

// 'no reason recorded', plus ': ' and the last history detail when the record has one.
function fallbackReason(rec) {
  let detail = null;
  if (Array.isArray(rec.history)) {
    for (let i = rec.history.length - 1; i >= 0; i--) {
      const h = rec.history[i];
      const d = h && typeof h === 'object' ? h.detail : h;
      if (typeof d === 'string' && d.trim()) { detail = d; break; }
    }
  }
  return `no reason recorded${detail ? ': ' + detail : ''}`.slice(0, MAX_REASON_CHARS);
}

// Newest `at` of a task_stalled event in the journal or the rotated journal; null when there is none yet.
function newestStall(fs, pipelineDir) {
  const lines = [];
  for (const file of [queueEvents.journalPath(pipelineDir), queueEvents.rotatedPath(pipelineDir)]) {
    try { lines.push(...fs.readFileSync(file, 'utf8').split('\n')); } catch { /* not written yet */ }
  }
  let newest = null;
  for (const l of lines) {
    if (!l) continue;
    try {
      const e = JSON.parse(l);
      if (e && e.type === 'task_stalled') {
        const t = Date.parse(e.at);
        if (Number.isFinite(t) && (newest === null || t > newest)) newest = t;
      }
    } catch { /* a corrupt line is skipped */ }
  }
  return newest;
}

function start(opts = {}) {
  const fs = opts.fs || realFs;
  const watch = opts.watch || ((dir, cb) => fs.watch(dir, cb));
  const events = opts.events || queueEvents;
  const log = opts.log || ((m) => console.error(m));
  const projects = opts.projects || listProjects();
  const folders = [];
  const seenPipelines = new Set();

  function listJson(dir) {
    try { return new Set(fs.readdirSync(dir).filter((n) => n.endsWith('.json'))); } catch { return new Set(); }
  }

  function announce(folder, name, rec) {
    const taskId = typeof rec.taskId === 'string' && rec.taskId ? rec.taskId : path.basename(name, '.json');
    try {
      events.append(folder.pipelineDir, {
        type: 'task_stalled',
        taskId,
        project: folder.pipelineDir,
        stage: folder.stage,
        reason: reasonOf(folder.stage, rec) || fallbackReason(rec),
        since: null,
      }, { fs });
      return true;
    } catch (e) {
      log(`stall-announcer: could not append task_stalled for ${taskId} (${folder.stage}) in ${folder.pipelineDir}: ${e.message}`);
      return false;
    }
  }

  function onName(folder, name) {
    if (!name || !name.endsWith('.json')) return;
    const file = path.join(folder.dir, name);
    if (!fs.existsSync(file)) { folder.known.delete(name); return; }
    const rec = readRecord(fs, file);
    if (!rec) return;                      // half-written: not remembered, the next change event reads it again
    if (folder.known.has(name)) return;    // rewritten in place: already announced
    if (announce(folder, name, rec)) folder.known.add(name);
  }

  function rescan(folder) {
    const present = listJson(folder.dir);
    for (const name of [...folder.known]) if (!present.has(name)) folder.known.delete(name);
    for (const name of present) onName(folder, name);
  }

  function mtimeOf(file) {
    try { return fs.statSync(file).mtimeMs; } catch { return 0; }
  }

  function closeWatcher(folder) {
    try { if (folder.watcher && typeof folder.watcher.close === 'function') folder.watcher.close(); } catch { /* already closed */ }
    folder.watcher = null;
  }

  function arm(folder, newest) {
    for (const name of listJson(folder.dir)) {
      const file = path.join(folder.dir, name);
      const rec = readRecord(fs, file);
      if (!rec) continue;                  // half-written: read again on its next change event
      if (newest !== null && mtimeOf(file) > newest) {
        if (announce(folder, name, rec)) folder.known.add(name);
      } else {
        folder.known.add(name);            // already there before this start: not announced again
      }
    }
    try {
      folder.watcher = watch(folder.dir, (eventType, filename) => {
        try {
          if (filename) onName(folder, String(filename));
          else rescan(folder);
        } catch (e) { log(`stall-announcer: ${folder.dir}: ${e.message}`); }
      });
      if (folder.watcher && typeof folder.watcher.on === 'function') {
        folder.watcher.on('error', (e) => {
          log(`stall-announcer: watch on ${folder.dir} failed (${e.message}); it is set up again on the next watchdog start`);
          closeWatcher(folder);
        });
      }
    } catch (e) {
      log(`stall-announcer: could not watch ${folder.dir}: ${e.message}`);
    }
  }

  for (const p of projects) {
    const pipelineDir = p && p.pipelineDir;
    if (!pipelineDir || seenPipelines.has(pipelineDir)) continue;
    seenPipelines.add(pipelineDir);
    const newest = newestStall(fs, pipelineDir);
    for (const stage of STAGES) {
      const folder = { pipelineDir, stage, dir: path.join(pipelineDir, 'queue', stage), known: new Set(), watcher: null };
      try {
        fs.mkdirSync(folder.dir, { recursive: true });
      } catch (e) {
        log(`stall-announcer: could not create ${folder.dir}: ${e.message}`);
        continue;
      }
      folders.push(folder);
      arm(folder, newest);
    }
  }

  return {
    folders,
    stop() { for (const f of folders) closeWatcher(f); },
  };
}

module.exports = { start, reasonOf, newestStall, STAGES };

if (require.main === module) {
  const s = start({});
  require('./exit-on-new-code.js').exitOnNewCode({ name: 'stall-announcer' });
  console.error(`stall-announcer: watching ${s.folders.length} folder(s)`);
}
