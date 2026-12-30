'use strict';

// exit-on-new-code.js -- a listener the watchdog keeps alive (scripts/lib/dead-process-loop.sh) leaves by itself when a file it has loaded changes, so the next tick starts
// it again on the merged code. Same idea as src/scheduler.js, for listeners without a scheduler. Why (2026-12-26): stalled-task-question.js ran two days on old code after a
// merge, because the starter only checks that one copy is alive.
//
// Event-woken: one watch on the source folder, no timer. A listener's pass is synchronous, so this handler can only run between two passes, never inside one.
// The watch cannot be set up, or fails later -> one log line; the listener goes on with the code it has.

const realFs = require('node:fs');
const path = require('node:path');

// The names of the files directly in `dir` that this process has loaded (a file required late counts from then on).
function loadedIn(dir, cache = require.cache) {
  return new Set(Object.keys(cache).filter((f) => path.dirname(f) === dir).map((f) => path.basename(f)));
}

function exitOnNewCode({ name, dir = __dirname, fs = realFs, loaded = () => loadedIn(dir), leave = () => process.exit(0), log = (m) => console.error(m) }) {
  const failed = (e) => log(`${name}: its own code is not watched (${e && e.message ? e.message : e}); a merge needs a restart by hand`);
  try {
    const watcher = fs.watch(dir, (eventType, filename) => {
      if (!filename || !loaded().has(String(filename))) return;
      log(`${name}: ${filename} changed, leaving so the watchdog starts it on the new code`);
      leave();
    });
    if (watcher && typeof watcher.on === 'function') watcher.on('error', failed);
    return watcher;
  } catch (e) {
    failed(e);
    return null;
  }
}

module.exports = { exitOnNewCode, loadedIn };
