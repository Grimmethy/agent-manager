'use strict';

// Dirty episode notifications: one alert when a repo goes dirty, one when it clears.
//
// A "dirty episode" starts when `setRepoApplyHold` records a NEW hold (not when an
// existing hold is refreshed) and ends when `clearRepoApplyHold` removes it. The
// notification payload names each dirty file and the last writer (process or session,
// if known). Nothing else is sent until the hold clears, then one 'cleared' note.
//
// The `notify` function from src/notify.js already deduplicates by `key` within a
// window, so this module uses one key per repo (`dirty-episode:<repo>`) for the
// start alert and another (`dirty-cleared:<repo>`) for the clear alert. Callers that
// see a hold already exist should NOT re-notify; they just update the record.
//
// `lastWriter` is captured from the `AGENT_MANAGER_NOTIFY_LAST_WRITER` env var when
// set (e.g. by a wrapper that knows the writing process), otherwise it is null. The
// field is stored per-file in the hold record for traceability.

const { notify } = require('./notify.js');
const { getRepoApplyHold } = require('./lib/repo-apply-hold.js');

const DIRTY_KEY_PREFIX = 'dirty-episode:';
const CLEARED_KEY_PREFIX = 'dirty-cleared:';

// Send one notification per dirty episode (the start alert). Idempotent: if a hold
// already exists for this repo, the notify module's own dedup will suppress it.
// Returns { sent: boolean, reason: string } matching notify's shape.
function notifyDirtyEpisode(repo, { files, lastWriter, reason, now } = {}) {
  const key = `${DIRTY_KEY_PREFIX}${repo}`;
  const title = `Dirty apply clone: ${repo}`;
  const fileLines = (Array.isArray(files) && files.length)
    ? files.map((f) => {
        const writer = lastWriter && lastWriter[f] ? ` (last writer: ${lastWriter[f]})` : '';
        return `  - ${f}${writer}`;
      }).join('\n')
    : '  (none listed)';
  const text = [
    `Hold reason: ${reason || 'unknown'}`,
    '',
    'Dirty files:',
    fileLines,
  ].join('\n').slice(0, 1000);
  return notify({ level: 'urgent', key, title, text }, { now });
}

// Send one notification when the hold clears. Uses a different key so it is not
// suppressed by the start-alert dedup.
function notifyDirtyCleared(repo, { now } = {}) {
  const key = `${CLEARED_KEY_PREFIX}${repo}`;
  const title = `Apply hold cleared: ${repo}`;
  const text = `The apply hold for ${repo} has been cleared. Tasks can now proceed.`.slice(0, 1000);
  return notify({ level: 'urgent', key, title, text }, { now });
}

// Read the current hold to check if one exists (used by callers to decide whether
// to notify on set). Returns the record or null.
function getHold(repo) {
  try {
    return getRepoApplyHold(repo);
  } catch {
    return null;
  }
}

module.exports = { notifyDirtyEpisode, notifyDirtyCleared, getHold, DIRTY_KEY_PREFIX, CLEARED_KEY_PREFIX };
