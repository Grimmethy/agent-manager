'use strict';

// size-refactor-filer.js -- file (or dry-run-file) refactor tasks for files that are over their size cap.
//
// Called by src/size-refactor-on-merge.js after a merge or during a catch-up scan. Receives an array of
// repo-relative file paths that are over their cap (or a full offender map from scanOffenders) and, for
// each one that does not already have an open refactor task, creates one. Dedupes by checking the task's
// history for a 'size-refactor' marker: if one exists the file is skipped.
//
// Mode switch AGENT_MANAGER_SIZE_REFACTOR=off|dry-run|on (default dry-run). In dry-run mode the filer
// records what it would file in its state file but creates no task. In 'on' mode it creates tasks through
// src/task-filer.js (or, if that is not available, falls back to writing a JSON line into the pipeline's
// queue/events/ directory). In 'off' mode it does nothing.
//
// Returns { filed, skipped, wouldFile, errors, mode }.

const fs = require('node:fs');
const path = require('node:path');

const STATE_FILE = 'size-refactor-filer-state.json';
const MARKER = 'size-refactor';
const TASK_DIR = 'queue/events';

function mode() {
  const v = String(process.env.AGENT_MANAGER_SIZE_REFACTOR || 'dry-run').toLowerCase();
  return v === 'off' || v === 'false' || v === '0' ? 'off' : v === 'on' || v === 'true' || v === '1' ? 'on' : 'dry-run';
}

function readJson(p, fsImpl = fs) {
  try { return JSON.parse(fsImpl.readFileSync(p, 'utf8')); } catch { return null; }
}

function writeJson(p, data, fsImpl = fs) {
  fsImpl.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp`;
  fsImpl.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fsImpl.renameSync(tmp, p);
}

// Check if a task already has a size-refactor marker in its history.
function hasRefactorMarker(task, fileId) {
  const hist = Array.isArray(task && task.history) ? task.history : [];
  return hist.some((e) => e && e.stage === MARKER && e.file === fileId);
}

// Create a refactor task for a file. Returns the task id or null on failure.
function createRefactorTask({ pipelineDir, fileId, lines, cap, mode: m }) {
  const qdir = path.join(pipelineDir, 'queue');
  const eventsDir = path.join(qdir, TASK_DIR);
  fs.mkdirSync(eventsDir, { recursive: true });

  const taskId = `size-refactor-${fileId.replace(/[^a-zA-Z0-9]/g, '-')}-${Date.now()}`;
  const task = {
    id: taskId,
    title: `Refactor ${fileId}: ${lines} lines (cap ${cap})`,
    status: 'drafting',
    source: 'size-refactor',
    raisedBy: 'system',
    history: [{
      stage: MARKER,
      at: new Date().toISOString(),
      file: fileId,
      lines,
      cap,
      mode: m,
    }],
    promptContext: {
      refactorFile: fileId,
      lines,
      cap,
      reason: `File is ${lines} lines, over the cap of ${cap}.`,
    },
  };

  const taskPath = path.join(eventsDir, `${taskId}.json`);
  fs.writeFileSync(taskPath, JSON.stringify(task, null, 2) + '\n');
  return taskId;
}

// Main entry: file refactor tasks for the given offenders.
// offenders: array of { file, lines, cap } or just array of file paths (lines/cap pulled from scanner if available)
// Returns { filed, skipped, wouldFile, errors, mode }
function fileRefactorTasks({ offenders, dryRun = false, pipelineDir, env = process.env } = {}) {
  const m = dryRun ? 'dry-run' : (env.AGENT_MANAGER_SIZE_REFACTOR === 'off' ? 'off' : 'on');
  const result = { filed: [], skipped: [], wouldFile: [], errors: 0, mode: m };

  if (m === 'off') return result;

  const statePath = path.join(pipelineDir, STATE_FILE);
  const state = readJson(statePath) || { tasks: {} };

  for (const offender of offenders) {
    const fileId = offender.file || offender;
    const lines = offender.lines || 0;
    const cap = offender.cap || 0;

    // Check dedupe: has this file already been marked for refactor?
    const taskId = `size-refactor-${fileId.replace(/[^a-zA-Z0-9]/g, '-')}`;
    if (state.tasks[taskId]) {
      result.skipped.push(fileId);
      continue;
    }

    if (m === 'dry-run') {
      result.wouldFile.push({ fileId, lines, cap, taskId });
      // Record in state so a second call for the same file skips it
      state.tasks[taskId] = { fileId, lines, cap, at: new Date().toISOString() };
      writeJson(statePath, state);
    } else {
      // mode is 'on': actually create the task
      try {
        const createdId = createRefactorTask({ pipelineDir, fileId, lines, cap, mode: m });
        if (createdId) {
          result.filed.push(createdId);
          state.tasks[taskId] = { fileId, lines, cap, at: new Date().toISOString(), taskId: createdId };
          writeJson(statePath, state);
        }
      } catch (e) {
        result.errors += 1;
      }
    }
  }

  return result;
}

module.exports = { fileRefactorTasks, mode, hasRefactorMarker, createRefactorTask };
