'use strict';

// Developer-case applier (step 5 of 8 of the developer-case chain). applyHandoff(handoff, caseInput, opts) acts on one handoff
// returned by runDeveloperTurn (src/developer-turn.js). It changes the queue only through requeueBlockedTask and withdrawTask
// (src/chat-task-requeue.js). withdrawTask archives: it moves the record to queue/done/_archived_no_action/ and never deletes it.
// This module never calls unlink itself.
//
// Archive guard: an archive is applied only when every dependsOn entry is settled AND the handoff gives a non-empty reason.
// A dependency is settled when it is archived, or in done/ with a mergedAt stamp or terminalDisposition 'noop'. A built but
// unmerged dependency (terminalDisposition 'pending-merge') is still open. An open dependency defers the archive: the task keeps
// its dependsOn and waits. Every archive, pass-up, dedup-link and refusal is logged once through logDeveloperCase.

const logLib = require('./developer-case-log.js');
const { requeueBlockedTask, withdrawTask } = require('./chat-task-requeue.js');
const { findTaskAnywhere } = require('./task-anywhere.js');

const HANDOFF_KINDS = ['link-dependsOn', 'rewrite-split', 'add-file-or-tool', 'fix-pipeline-fault', 'archive', 'design-gap', 'send-back'];

function defaultPipelineDir() {
  return process.env.AGENT_MANAGER_PIPELINE_DIR || process.env.AGENT_MANAGER_REPO_ROOT || process.cwd();
}

// True when a found dependency counts as settled. A done/ record needs mergedAt or terminalDisposition 'noop'.
function isSettled(dep) {
  if (!dep) return false;
  if (dep.foundState === 'archived') return true;
  if (dep.foundState !== 'done') return false;
  const d = dep.data || {};
  return Boolean(d.mergedAt) || d.terminalDisposition === 'noop';
}

// Returns the dependsOn ids that are still open. A dependency that cannot be found counts as open (fail closed).
function openDependencies(pipelineDir, taskId, caseInput) {
  const ids = new Set();
  for (const id of Array.isArray(caseInput.dependsOn) ? caseInput.dependsOn : []) ids.add(String(id));
  const own = findTaskAnywhere(pipelineDir, taskId);
  for (const id of own && own.data && Array.isArray(own.data.dependsOn) ? own.data.dependsOn : []) ids.add(String(id));
  const open = [];
  for (const depId of ids) {
    const dep = findTaskAnywhere(pipelineDir, depId);
    if (!isSettled(dep)) open.push(depId);
  }
  return open;
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : '';
}

// handoff: one object from runDeveloperTurn. caseInput: the case it answers. opts: { pipelineDir, repoRoot } for tests.
// Returns { ok, ... }. Never throws for an expected refusal.
async function applyHandoff(handoff, caseInput, opts = {}) {
  const pipelineDir = opts.pipelineDir || defaultPipelineDir();
  const repoRoot = opts.repoRoot || pipelineDir;
  const c = caseInput && typeof caseInput === 'object' ? caseInput : {};
  const taskId = textOf(c.taskId);
  const base = { type: 'developer-case', taskId: c.taskId, featureId: c.featureId, level: c.level, causeClass: c.causeClass };
  const logAt = (level, action, outcome) => logLib.logDeveloperCase({ ...base, level: level || base.level, action, outcome }, pipelineDir);
  const log = (action, outcome) => logAt(undefined, action, outcome);

  const kind = handoff && typeof handoff === 'object' ? handoff.kind : undefined;
  if (!taskId || !HANDOFF_KINDS.includes(kind)) {
    log('pass-up', 'unknown-handoff');
    return { ok: false, error: 'unknown handoff or missing taskId' };
  }

  if (kind === 'archive') {
    const open = openDependencies(pipelineDir, taskId, c);
    if (open.length) {
      log('dedup-link', 'waits-on-open-dependsOn');
      return { ok: true, deferred: true, open };
    }
    const reason = textOf(handoff.reason);
    if (!reason) {
      log('archive', 'refused-no-reason');
      return { ok: false, error: 'archive needs a non-empty reason' };
    }
    const res = withdrawTask(pipelineDir, taskId, reason);
    log('archive', res.ok ? 'archived' : 'withdraw-failed');
    return res;
  }

  if (kind === 'design-gap') {
    // Stops for a person: no queue change at all.
    logAt('design-gap', 'pass-up', 'design-gap');
    return { ok: true, stopped: true };
  }

  if (kind === 'send-back') {
    // Re-enters the Haiku lane carrying the change as feedback.
    const change = textOf(handoff.change);
    if (!change) {
      log('pass-up', 'no-change-given');
      return { ok: false, error: 'send-back needs a change' };
    }
    const res = await requeueBlockedTask(pipelineDir, repoRoot, taskId, { state: 'blocked', feedback: change });
    if (!res.ok) log('pass-up', 'requeue-failed');
    return res;
  }

  if (kind === 'link-dependsOn') {
    // Requeues the task; its dependsOn is carried over, so it waits on the dependency.
    const feedback = textOf(handoff.feedback) || undefined;
    const res = await requeueBlockedTask(pipelineDir, repoRoot, taskId, { state: 'blocked', feedback });
    log('dedup-link', res.ok ? 'linked' : 'requeue-failed');
    return res;
  }

  // rewrite-split, add-file-or-tool, fix-pipeline-fault: requeue with the handoff's feedback.
  const feedback = textOf(handoff.feedback);
  if (!feedback) {
    log('pass-up', 'no-feedback');
    return { ok: false, error: `${kind} needs feedback` };
  }
  const res = await requeueBlockedTask(pipelineDir, repoRoot, taskId, { state: 'blocked', feedback });
  if (!res.ok) log('pass-up', 'requeue-failed');
  return res;
}

module.exports = { applyHandoff, openDependencies, HANDOFF_KINDS };
