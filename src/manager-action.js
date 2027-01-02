'use strict';

// FF-39: the dev manager's critical-stall actions. FF-47 adds file-fix: file one premium, red fix task in the repo that owns the fault, naming the stalled task it blocks, after a dedupe-gate search (see src/manager-action-routes.js). Each is carried out through a route that is injected by the caller and recorded
// on the task's history with who did it and why. This module never edits a queue file: routes do the work, appendHistory records it.
// The closed list below is the only limit. Anything else is refused by name, and so is every ownerOnlyKinds entry in src/chain.json.

const { readChain, isOwnerOnly } = require('./chain');
const FORM = require('./acceptance-form-rules.json');

const ACTIONS = ['answer', 'correction', 'pin', 'give-to-idle-lane', 'premium', 'file-fix', 'leave', 'rewrite'];
const REFUSED_NAMES = ['merge', 'discard', 'archive', 'add-critical', 'clear-critical', 'switch-lane-on'];

// rewrite: a check-word line needs a replacement that names the same file; an owner line is never dropped or reworded.
const CHECK_WORDS = /(test|check|refuse|safe|guard|permission|secret|owner)/i;
const OWNER = /\bowner\b/i;
const SHOWN_BY = /^[^\s:]+:\d+$/;
function namesFile(line, file) {
  const esc = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\w./-])${esc}(?![\\w/-]|\\.\\w)`).test(line);
}

// Every form rule a rewrite breaks, in one go, so one corrected answer can fix them all. The limits are the ones the amend route refuses on
// (python/dashboard/acceptance_override.py reads the same file and counts characters the same way).
function rewriteFormErrors(text, list) {
  const broken = [];
  if (typeof text !== 'string' || !text.trim()) broken.push('text is required');
  if (!Array.isArray(list) || list.length === 0) return [...broken, 'a non-empty acceptanceCriteria list is required'];
  if (list.length > FORM.maxLines) broken.push(`acceptanceCriteria has ${list.length} lines, at most ${FORM.maxLines} are allowed`);
  list.forEach((line, i) => {
    if (typeof line !== 'string' || !line.trim()) broken.push(`acceptanceCriteria line ${i + 1} is not text`);
    else if ([...line.trim()].length > FORM.maxLineChars) broken.push(`acceptanceCriteria line ${i + 1} has ${[...line.trim()].length} characters, at most ${FORM.maxLineChars} are allowed`);
  });
  return broken;
}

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
async function takeAction({ task, action, reason, by, text, acceptanceCriteria, dropped } = {}, routes = {}) {
  if (!task || !task.id) return { ok: false, refusedBy: 'input', reason: 'task is required' };
  const taskId = task.id;
  const base = { action, reason, by };
  // true only when the audit line was written: appendHistory answers false for a missing record or a failed write.
  // A throwing appendHistory counts as a failed write: record answers false, so the refusal still returns its own { ok: false, refusedBy, reason } shape.
  const record = async (event, fields) => {
    try {
      return (await routes.appendHistory(taskId, event, { ...base, ...fields })) !== false;
    } catch {
      return false;
    }
  };
  const historyFailed = (extra = {}) => ({ ok: false, refusedBy: 'history', reason: 'audit history write failed: no manager-action line was recorded on the task', historyWritten: false, ...extra });
  const refuse = async (refusedBy, why) => {
    const count = bumpRefusal(taskId, action);
    const wrote = await record('manager-action-refused', { result: 'refused', refusedBy, refusal: why, count });
    return { ok: false, refusedBy, reason: why, ...(wrote ? {} : { historyWritten: false }) };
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
      if (!(await record('manager-action-left-alone', { result: 'left-alone' }))) return historyFailed();
    } catch (err) {
      return { ok: false, refusedBy: 'error', reason: err.message };
    }
    return { ok: true, action, result: { reason } };
  }
  // premium on a task that is already premium is refused, and the refusal names leave.
  if (action === 'premium' && task.premiumPriority === true) {
    return refuse('premium-already-set', 'premium is already set: use leave with a reason');
  }

  // rewrite: replaces the text and acceptance list. Every refusal happens before any history write or route call.
  if (action === 'rewrite') {
    const broken = rewriteFormErrors(text, acceptanceCriteria);
    if (broken.length) return refuse('input', broken.join('; '));
    const pc = task.promptContext || {};
    const oldText = typeof pc.rawText === 'string' ? pc.rawText : '';
    const oldList = Array.isArray(pc.acceptanceCriteria) ? pc.acceptanceCriteria : [];
    const drops = Array.isArray(dropped) ? dropped : [];
    // Every owner or check-word line of the old text must survive word for word in the new text.
    const newLines = text.split('\n').map((l) => l.trim());
    for (const raw of oldText.split('\n')) {
      const line = raw.trim();
      if (!line || !(OWNER.test(line) || CHECK_WORDS.test(line))) continue;
      if (newLines.includes(line)) continue;
      // A text line may go when dropped names it word for word with a path:number, the same rule as an acceptance line. A line about the owner never goes.
      const entry = drops.find((d) => d && d.line === line);
      if (OWNER.test(line) || !entry || typeof entry.shownBy !== 'string' || !SHOWN_BY.test(entry.shownBy)) {
        return refuse('text-drop', `text-drop: ${JSON.stringify(line)}`);
      }
    }
    const missing = oldList.filter((line) => !acceptanceCriteria.includes(line));
    // An owner acceptance line is never dropped or reworded, even when a replacement names the same file.
    const ownerLost = missing.find((line) => OWNER.test(line));
    if (ownerLost !== undefined) return refuse('owner-line', `owner-line: ${JSON.stringify(ownerLost)}`);
    for (const line of missing) {
      const entry = drops.find((d) => d && d.line === line);
      if (!entry || typeof entry.shownBy !== 'string' || !SHOWN_BY.test(entry.shownBy)) {
        return refuse('unlisted-drop', `unlisted-drop: ${JSON.stringify(line)}`);
      }
      if (CHECK_WORDS.test(line)) {
        const file = entry.shownBy.split(':')[0];
        if (!acceptanceCriteria.some((l) => namesFile(l, file))) {
          return refuse('drops-check', `drops-check: ${JSON.stringify(line)}`);
        }
      }
    }
    try {
      if (!(await record('manager-action-rewrite-old', { result: 'ok', old: { text: oldText, acceptanceCriteria: oldList, dropped: drops } }))) return historyFailed();
    } catch (err) {
      return { ok: false, refusedBy: 'error', reason: err.message };
    }
    let result;
    try {
      result = await routes.rewrite(task, { reason, rawText: text, acceptanceCriteria });
    } catch (err) {
      const wrote = await record('manager-action-error', { result: 'error', error: err.message });
      return { ok: false, refusedBy: 'error', reason: err.message, ...(wrote ? {} : { historyWritten: false }) };
    }
    if (!result || result.ok !== true) return refuse('route', (result && result.reason) || 'rewrite: route refused');
    // The rewrite already ran: a missing line is reported on the result, not retried.
    if (!(await record('manager-action', { result: 'ok' }))) return historyFailed({ action, result });
    return { ok: true, action, result };
  }

  // (e) the injected route carries out the action.
  const route = routes[action];
  if (typeof route !== 'function') return refuse('route', `${action}: no route injected`);
  let result;
  try {
    result = await route(task, { reason, by });
  } catch (err) {
    const wrote = await record('manager-action-error', { result: 'error', error: err.message });
    return { ok: false, refusedBy: 'error', reason: err.message, ...(wrote ? {} : { historyWritten: false }) };
  }
  // A movedOn result is the route's own answer, not a refusal: it goes back to the caller unchanged, with its folder and text. No history line here.
  if (result && result.movedOn === true) return result;
  // A route that refuses returns its reason to the caller in this same call.
  if (!result || result.ok !== true) {
    return refuse('route', (result && result.reason) || `${action}: route refused`);
  }

  // (f) record the success. The route already ran, so a missing line is reported on the result, not retried.
  if (!(await record('manager-action', { result: 'ok' }))) return historyFailed({ action, result });
  return { ok: true, action, result };
}

module.exports = { takeAction, ACTIONS, REFUSED_NAMES };
