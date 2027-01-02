'use strict';

// Wake latency for the queue watcher: the gap from a task file appearing in queue/pending to the doorbell being rung.
// Runs entirely in a temp directory (queue and cache root both inside it), with the production debounce, and touches no live queue or model.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startQueueWatch } = require('./queue-watch.js');

const MAX_GAP_MS = 3000;

test('a task file in queue/pending rings the doorbell within 3 s', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-watch-latency-'));
  const pendingDir = path.join(tmp, 'queue', 'pending');
  const cacheDir = path.join(tmp, 'cache');
  fs.mkdirSync(pendingDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });

  const prevCache = process.env.AGENT_MANAGER_QUEUE_CACHE_DIR;
  process.env.AGENT_MANAGER_QUEUE_CACHE_DIR = cacheDir;

  let handle = null;
  try {
    let ringAt = null;
    const rang = new Promise((resolve) => {
      handle = startQueueWatch(tmp, { onDoorbell: () => { ringAt = Date.now(); resolve(); } });
    });

    // Let fs.watch attach before the write (the watcher is synchronous, so this is a single tick).
    await new Promise((r) => setTimeout(r, 50));

    const deadline = new Promise((_, reject) => {
      const t = setTimeout(() => reject(new Error(`no doorbell within ${MAX_GAP_MS} ms`)), MAX_GAP_MS);
      t.unref();
    });

    const createdAt = Date.now();
    fs.writeFileSync(path.join(pendingDir, 'HUB-latency-probe.json'), '{}');
    await Promise.race([rang, deadline]);

    const gap = ringAt - createdAt;
    console.log(`queue-watch wake latency: ${gap} ms (file create -> doorbell)`);
    assert.ok(gap >= 0 && gap <= MAX_GAP_MS, `gap ${gap} ms exceeds ${MAX_GAP_MS} ms`);
  } finally {
    if (handle) handle.stop();
    if (prevCache === undefined) delete process.env.AGENT_MANAGER_QUEUE_CACHE_DIR;
    else process.env.AGENT_MANAGER_QUEUE_CACHE_DIR = prevCache;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
