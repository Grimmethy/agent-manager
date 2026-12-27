'use strict';

// FF-25: lists developer build tasks that have stopped, and since when.
// Pure: takes {state, record} entries the caller already read from the queue, and returns
// {id, state, since} for each one whose state is in stoppedStates. Reads no files, sets no timers.
// The caller chooses the stopped folders (e.g. ['blocked', 'needs-clarification']); record.status is never read.

function sinceFor(state, history) {
  if (!Array.isArray(history) || history.length === 0) return null;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i] && history[i].stage === state) return history[i].at == null ? null : history[i].at;
  }
  const last = history[history.length - 1];
  return last && last.at != null ? last.at : null;
}

function stalledWork(entries, stoppedStates) {
  const stopped = new Set(stoppedStates || []);
  const out = [];
  for (const entry of entries || []) {
    if (!entry || !stopped.has(entry.state)) continue;
    const record = entry.record || {};
    out.push({
      id: record.id,
      state: entry.state,
      since: sinceFor(entry.state, record.history),
    });
  }
  return out;
}

module.exports = { stalledWork };
