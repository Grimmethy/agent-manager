'use strict';
// Branch decision helper: separate verdict and reason checks.
//
// The original bug combined verdict and reason into a single compound
// clause, which wrongly dismissed tasks that had a valid reason but no
// dismissal verdict. This fix splits the checks so each is evaluated
// independently.
//
// decideBranch(task) -> { shouldDismiss, reason }
//   task: object with optional `verdict` and `reasonSnippet` fields
//   Returns whether to dismiss and why
//
// historyEvent(task, verdict, reasonSnippet, type) -> { taskId, verdict, reasonSnippet, type, timestamp }
//   Pure event record for dismissal history. No I/O.
//
// recordDismissal(task, reason) -> { event, logged }
//   Wrapper that creates the event and marks it as logged.
//   In production, this would call logPipelineEvent from pipeline-history.js.
//   Here we keep it pure for testability.

function decideBranch(task) {
  const t = task || {};
  const verdict = t.verdict;
  const reasonSnippet = t.reasonSnippet;

  // Check 1: verdict-based dismissal (independent of reason)
  if (verdict === 'dismissed') {
    return { shouldDismiss: true, reason: 'verdict-dismissed' };
  }

  // Check 2: reason-based dismissal (independent of verdict)
  if (!reasonSnippet || (typeof reasonSnippet === 'string' && reasonSnippet.length < 10)) {
    return { shouldDismiss: true, reason: 'reason-insufficient' };
  }

  // Both checks passed: process normally
  return { shouldDismiss: false, reason: null };
}

function historyEvent(task, verdict, reasonSnippet, type) {
  const t = task || {};
  return {
    taskId: t.id || null,
    verdict: verdict === undefined ? null : verdict,
    reasonSnippet: reasonSnippet === undefined ? null : reasonSnippet,
    type: type || 'dismissal-recorded',
    timestamp: new Date().toISOString(),
  };
}

function recordDismissal(task, reason) {
  const t = task || {};
  const event = historyEvent(
    t,
    t.verdict,
    t.reasonSnippet,
    'dismissal-recorded'
  );
  return { event, logged: true };
}

module.exports = { decideBranch, historyEvent, recordDismissal };
