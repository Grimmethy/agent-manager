'use strict';

// FF-39: the dev manager's critical-stall actions. FF-47 adds file-fix: file one premium, red fix task in the repo that owns the fault, naming the stalled task it blocks, after a dedupe-gate search (see src/manager-action-routes.js). Each is carried out through a route that is injected by the caller and recorded
// on the task's history with who did it and why. This module never edits a queue file: routes do the work, appendHistory records it.
// The closed list below is the only limit. Anything else is refused by name, and so is every ownerOnlyKinds entry in src/chain.json.

const { readChain, isOwnerOnly } = require('./chain');

const ACTIONS = ['answer', 'correction', 'pin', 'give-to-idle-lane', 'premium', 'file-fix', 'leave'];
const REFUSED_NAMES = ['merge', 'discard', 'archive', 'add-critical', 'clear-critical', 'switch-lane-on'];

// Refusal counts keyed on task id plus action, so one refused case does not hide another task's case.
const refusalCounts = new Map();

function bumpRefusal(taskId, action) {
  const key = `${taskId}|${action}`;
  const count = (refusalCounts.get(key) || 0) + 1;
  refusalCounts.set(key, count);
  return count;
}

// takeAction({ task, action, reason, by }, routes)
// routes: { answer, correction, pin, 'give-to-idle-lane', premium } each (task, { reason, by }) => { ok, reason? } (or throws),
//         appendHistory(taskId, event, fields), and optionally readChain() for tests.
// Returns { ok, action, result } on success, or { ok: false, refusedBy, reason } on any refusal or error.
async function takeAction({ task, action, reason, by } = {}, routes = {}) {
  if (!task || !task.id) return { ok: false, refusedBy: 'input', reason: 'task is required' };
  const taskId = task.id;
  const base = { action, reason, by };
  const record = (event, fields) => routes.appendHistory(taskId, event, { ...base, ...fields });
  const refuse = async (refusedBy, why) => {
    const count = bumpRefusal(taskId, action);
    await record('manager-action-refused', { result: 'refused', refusedBy, refusal: why, count });
    return { ok: false, refusedBy, reason: why };
  };

  // (a) reason and by are required before any route is called.
  if (!reason || !by) return refuse('input', 'reason and by are required');
  // (b) closed list, refused by name.
  if (REFUSED_NAMES.includes(action)) return refuse('name', `${action}: refused by name, not a dev-manager action`);
  if (!ACTIONS.includes(action)) return refuse('name', `${action}: not in the closed action list`);

  // (d) read the chain; fail closed if it cannot be read.
  let chain;
  try {
    chain = (routes.readChain || readChain)();
  } catch (err) {
    return refuse('chain', `chain unreadable: ${err.message}`);
  }

  // An owner-only kind is refused by name and never reaches a route.
  if (chain.ownerOnlyKinds.includes(action)) return refuse('name', `${action}: owner-only kind, refused by name`);
  // (c) the question's kind, when one exists, decides whether the owner must answer.
  const kind = task.question && task.question.kind;
  if (kind && isOwnerOnly(kind, chain)) return refuse('owner-only', `owner-only:${kind}`);

  // leave: nothing changes on the task and no route runs. The reason was required by (a); the ledger line is the only write.
  if (action === 'leave') {
    try {
      await record('manager-action-left-alone', { result: 'left-alone' });
    } catch (err) {
      return { ok: false, refusedBy: 'error', reason: err.message };
    }
    return { ok: true, action, result: { reason } };
  }
  // premium on a task that is already premium is refused, and the refusal names leave.
  if (action === 'premium' && task.premiumPriority === true) {
    return refuse('premium-already-set', 'premium is already set: use leave with a reason');
  }

  // (e) the injected route carries out the action.
  const route = routes[action];
  if (typeof route !== 'function') return refuse('route', `${action}: no route injected`);
  let result;
  try {
    result = await route(task, { reason, by });
  } catch (err) {
    await record('manager-action-error', { result: 'error', error: err.message });
    return { ok: false, refusedBy: 'error', reason: err.message };
  }
  // A movedOn result is the route's own answer, not a refusal: it goes back to the caller unchanged, with its folder and text. No history line here.
  if (result && result.movedOn === true) return result;
  // A route that refuses returns its reason to the caller in this same call.
  if (!result || result.ok !== true) {
    return refuse('route', (result && result.reason) || `${action}: route refused`);
  }

  // (f) record the success.
  await record('manager-action', { result: 'ok' });
  return { ok: true, action, result };
}

module.exports = { takeAction, ACTIONS, REFUSED_NAMES };
