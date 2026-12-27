'use strict';

// Event-driven wake-up for idle lanes. Watches queue/pending; on each debounced change it refreshes the queue cache
// (through openQueueCache(...).names(), the single owner of the cache) and touches a doorbell file in the cache root
// named 'doorbell-' + cacheIdFor(pendingDir). A full revalidation runs every REVALIDATE_MS for in-place edits fs.watch does not report.

const fs = require('fs');
const path = require('path');
const { openQueueCache, cacheIdFor, cacheRoot, REVALIDATE_MS } = require('../src/queue-cache');

const DEBOUNCE_MS = 250;

function startQueueWatch(dir, opts = {}) {
  const pendingDir = path.join(dir, 'queue', 'pending');
  const watchFn = opts.watch || fs.watch;
  const debounceMs = opts.debounceMs !== undefined ? opts.debounceMs : DEBOUNCE_MS;
  const revalidateMs = opts.revalidateMs !== undefined ? opts.revalidateMs : REVALIDATE_MS;
  const onRefresh = opts.onRefresh || (() => {});
  const onDoorbell = opts.onDoorbell || (() => {});
  const onFatal = opts.onFatal || (() => {});
  const cacheOpts = opts.now !== undefined ? { now: opts.now } : {};

  let stopped = false;
  let timer = null;
  let interval = null;
  let watcher = null;

  function stop() {
    if (stopped) return;
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
    if (interval) clearInterval(interval);
    interval = null;
    if (watcher) {
      try { watcher.close(); } catch (_) { /* already closed */ }
      watcher = null;
    }
  }

  function fatal(err) {
    console.error(`queue-watch: ${err.message}`);
    stop();
    onFatal(err);
  }

  function refreshCache(forceFull) {
    try {
      const cache = openQueueCache(pendingDir, Object.assign({}, cacheOpts, forceFull ? { forceFull: true } : {}));
      const names = cache.names();
      cache.save();
      onRefresh(names);
    } catch (err) {
      console.error(`queue-watch: cache refresh failed: ${err.message}`);
    }
  }

  function ring() {
    try {
      const file = path.join(cacheRoot(), 'doorbell-' + cacheIdFor(pendingDir));
      fs.writeFileSync(file, String(Date.now()));
      onDoorbell(file);
    } catch (err) {
      console.error(`queue-watch: doorbell touch failed: ${err.message}`);
    }
  }

  function onChange() {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      refreshCache(false);
      ring();
    }, debounceMs);
  }

  try {
    watcher = watchFn(pendingDir, onChange);
  } catch (err) {
    fatal(err);
    return { stop };
  }
  watcher.on('error', fatal);

  // poll-ok: safety net requested by HUB1330 2/4 for in-place edits that fs.watch does not report. Each tick is one full stat pass over queue/pending (forceFull), every REVALIDATE_MS; the event path is fs.watch above.
  interval = setInterval(() => refreshCache(true), revalidateMs);

  return { stop };
}

if (require.main === module) {
  const dir = process.argv[2] || process.cwd();
  const handle = startQueueWatch(dir, { onFatal: () => process.exit(1) });
  process.on('SIGTERM', () => {
    handle.stop();
    process.exit(0);
  });
  process.stdout.write('queue-watch ready\n');
}

module.exports = { startQueueWatch, DEBOUNCE_MS };
