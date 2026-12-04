'use strict';

// Dispatch-queue mode of claimNext (FF-4/4a 5a, laneType 'node'). Uses node:test; no timers.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

test('claimNext with dispatchQueue on an empty queue returns null and leaves the queue unchanged', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-dispatch-'));
  const queueFile = path.join(dir, 'dispatch-queue.json');
  fs.writeFileSync(queueFile, '[]');
  const prev = process.env.AGENT_MANAGER_DISPATCH_QUEUE;
  process.env.AGENT_MANAGER_DISPATCH_QUEUE = queueFile;
  try {
    const { claimNext } = require('./node-claim.js');
    const out = claimNext({ nodeId: 'node-test', dispatchQueue: true, pipelineDirs: [], env: process.env, now: Date.now() });
    assert.equal(out, null);
    assert.equal(fs.readFileSync(queueFile, 'utf8'), '[]');
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_DISPATCH_QUEUE;
    else process.env.AGENT_MANAGER_DISPATCH_QUEUE = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
