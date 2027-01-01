'use strict';

// Discard sweep over existing waits (step 2 of 3). Finds every discarded step recorded in a
// finished record's history, calls discardActionsFor once per discarded step, then calls
// applyDiscardActions once per dependent with that dependent's full action list. Started by
// hand only (node src/dependency-discard-sweep.js <pipelineDir>, or require and call
// runDiscardSweep): there is no timer here.

const fs = require('fs');
const path = require('path');
const { discardActionsFor, applyDiscardActions } = require('./dependency-discard.js');

// Finished-record folders scanned for a discarded step (the daily archive months are not scanned here).
const DONE_DIRS = [path.join('queue', 'done'), path.join('queue', 'done', '_archived_no_action')];

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// A discarded step is a finished record with a branch-verdict history line that says discard.
// Lines written by applyDiscardActions (they start with 'dependency ') are a dependent's own
// repoint or clarify, not a discarded step, so they are skipped.
function discardedSteps(pipelineDir) {
  const steps = new Map();
  const unreadable = [];
  for (const rel of DONE_DIRS) {
    const dir = path.join(pipelineDir, rel);
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const data = readJson(path.join(dir, name));
      if (!data || typeof data !== 'object') {
        unreadable.push(path.join(rel, name));
        continue;
      }
      const id = data.id || name.slice(0, -'.json'.length);
      const history = Array.isArray(data.history) ? data.history : [];
      const line = history.find(
        (e) => e && e.stage === 'branch-verdict' && typeof e.detail === 'string'
          && /discard/i.test(e.detail) && !e.detail.startsWith('dependency '),
      );
      if (line && !steps.has(id)) steps.set(id, { reason: line.detail });
    }
  }
  return { steps, unreadable };
}

// Every action for every discarded step, computed before anything is written.
function planDiscardSweep(pipelineDir) {
  const { steps, unreadable } = discardedSteps(pipelineDir);
  const actions = [];
  const failed = [];
  for (const [stepId, verdict] of steps) {
    try {
      actions.push(...discardActionsFor(pipelineDir, stepId, verdict));
    } catch (err) {
      failed.push({ stepId, error: String((err && err.message) || err) });
    }
  }
  return { actions, failed, unreadable, steps: steps.size };
}

// Applies the plan: one applyDiscardActions call per dependent, with all of that dependent's actions.
function runDiscardSweep(pipelineDir) {
  const plan = planDiscardSweep(pipelineDir);
  const byTask = new Map();
  for (const action of plan.actions) {
    if (!byTask.has(action.taskId)) byTask.set(action.taskId, []);
    byTask.get(action.taskId).push(action);
  }
  const summary = {
    steps: plan.steps,
    dependents: 0,
    repointed: 0,
    clarified: 0,
    failed: [...plan.failed],
    unreadable: plan.unreadable,
  };
  for (const [taskId, actions] of byTask) {
    try {
      applyDiscardActions(pipelineDir, actions);
      summary.dependents += 1;
      for (const action of actions) {
        if (action.type === 'repoint') summary.repointed += 1;
        else summary.clarified += 1;
      }
    } catch (err) {
      summary.failed.push({ taskId, error: String((err && err.message) || err) });
    }
  }
  return summary;
}

if (require.main === module) {
  const pipelineDir = process.argv[2];
  if (!pipelineDir) {
    console.error('usage: node src/dependency-discard-sweep.js <pipelineDir>');
    process.exit(2);
  }
  console.log(JSON.stringify(runDiscardSweep(pipelineDir), null, 2));
}

module.exports = { discardedSteps, planDiscardSweep, runDiscardSweep };
