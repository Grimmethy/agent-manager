'use strict';

// Discard-to-dependents (step 1 of 3). When a branch verdict discards a step, every queued
// adhoc, pending, needs-clarification or blocked task whose dependsOn names that step must stop waiting on it:
//   - repoint: dependsOn swaps the discarded step for its replacement (a merged redo record
//     if one exists, otherwise the not-yet-merged replacement the verdict names);
//   - clarify: no replacement exists, so the dependent goes to needs-clarification with the
//     step name and the discard reason.
// coordinating is excluded on purpose: hub records need their own rule, to be written later.
// discardActionsFor only reads; applyDiscardActions is the one writer. Nothing here deletes a
// task file or a history line: the old id stays in history.

const fs = require('fs');
const path = require('path');
const { findMergedReplacement } = require('./dependency-release.js');
const { appendHistoryEvent } = require('./task-history.js');

const DEPENDENT_STATES = ['adhoc', 'pending', 'needs-clarification', 'blocked'];

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// Every adhoc, pending, needs-clarification or blocked task record: { file, state, id, data }.
function dependentRecords(pipelineDir) {
  const out = [];
  for (const state of DEPENDENT_STATES) {
    const dir = path.join(pipelineDir, 'queue', state);
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const file = path.join(dir, name);
      const data = readJson(file);
      if (!data || typeof data !== 'object') continue;
      out.push({ file, state, id: data.id || name.slice(0, -'.json'.length), data });
    }
  }
  return out;
}

// Actions for every adhoc, pending, needs-clarification or blocked task that depends on stepId. Returns [] (and writes
// nothing) when there are no dependents.
function discardActionsFor(pipelineDir, stepId, verdict) {
  const step = String(stepId || '').trim();
  if (!step) return [];
  const reason = verdict && verdict.reason ? String(verdict.reason) : '';
  const dependents = dependentRecords(pipelineDir).filter(
    (rec) => Array.isArray(rec.data.dependsOn) && rec.data.dependsOn.includes(step),
  );
  if (dependents.length === 0) return [];

  const cache = new Map();
  const merged = findMergedReplacement(pipelineDir, step, cache);
  const replacementId = merged ? merged.replacementId : (verdict && verdict.replacementId) || null;

  return dependents.map((rec) => {
    if (replacementId) {
      return { type: 'repoint', taskId: rec.id, from: step, to: replacementId, reason };
    }
    return { type: 'clarify', taskId: rec.id, stepId: step, reason };
  });
}

// Writes each action. Every write appends a branch-verdict history line that keeps the
// old id (or the step name) and the discard reason.
function applyDiscardActions(pipelineDir, actions) {
  const records = dependentRecords(pipelineDir);
  for (const action of Array.isArray(actions) ? actions : []) {
    if (!action) continue;
    const rec = records.find((r) => r.id === action.taskId);
    if (!rec) continue;
    const data = rec.data;
    if (action.type === 'repoint') {
      data.dependsOn = (data.dependsOn || []).map((d) => (d === action.from ? action.to : d));
      appendHistoryEvent(
        data,
        'branch-verdict',
        `dependency ${action.from} discarded; repointed from ${action.from} to ${action.to}: ${action.reason || 'no reason given'}`,
      );
    } else if (action.type === 'clarify') {
      data.status = 'needs-clarification';
      appendHistoryEvent(
        data,
        'branch-verdict',
        `dependency step ${action.stepId} discarded with no replacement: ${action.reason || 'no reason given'}`,
      );
    } else {
      continue;
    }
    fs.writeFileSync(rec.file, JSON.stringify(data, null, 2));
  }
}

module.exports = { discardActionsFor, applyDiscardActions };
