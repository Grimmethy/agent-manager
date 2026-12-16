'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// FF-14: no repo is starved. The dispatch queue is claimed in its own order (dispatchClaimNext takes the first eligible entry),
// so the top-ranked entry of a non-home project is claimed first, even when agent-manager has more work queued behind it.
// Each test uses temp files only: AGENT_MANAGER_DISPATCH_QUEUE points at a temp queue, and the instances dir is a temp dir.
// Run: node --test src/dispatch-two-repos.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { dispatchClaimNext } = require('./dispatch-claim.js');
const { pipelineFor } = require('./dispatch-tick.js');

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-two-repos-test-')); }

function entry(n, taskId, project, premium) {
  return {
    id: `00000000-0000-4000-8000-00000000000${n}`,
    size: 'normal',
    reason: 'FF-14 fixture',
    taskId,
    project,
    laneTypes: ['all'],
  };
}

// Books is entry 0 (no premium); agent-manager premium tasks follow it in the queue.
function fixtureQueue(root) {
  const books = path.join(root, 'books');
  const am = path.join(root, 'agent-manager');
  return {
    books,
    am,
    entries: [
      entry(1, 'BOOKS-FINANCE-1B', books, false),
      entry(2, 'AM-PREMIUM-1', am, true),
      entry(3, 'AM-PREMIUM-2', am, true),
      entry(4, 'AM-PLAIN-3', am, false),
    ],
  };
}

function withQueue(file, fn) {
  const prev = process.env.AGENT_MANAGER_DISPATCH_QUEUE;
  process.env.AGENT_MANAGER_DISPATCH_QUEUE = file;
  try { return fn(); } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_DISPATCH_QUEUE; else process.env.AGENT_MANAGER_DISPATCH_QUEUE = prev;
  }
}

test('first free lane claims the books entry; agent-manager work follows in queue order', () => {
  const dir = tmp();
  const q = path.join(dir, 'dispatch-queue.json');
  const { books, am, entries } = fixtureQueue(dir);
  fs.writeFileSync(q, JSON.stringify(entries));
  const now = Date.parse('2026-12-08T12:00:00Z');
  const opts = {
    instancesDir: dir,
    now,
    laneLookup: () => null,                                  // no lane registry entry: not refused, no scope filter
    nodeLastSeen: () => new Date(now).toISOString(),          // fresh claimant heartbeat, so a claimed entry is skipped next
  };
  const projects = [{ repoRoot: books, pipelineDir: path.join(dir, 'books-pipeline') }, { repoRoot: am, pipelineDir: path.join(dir, 'am-pipeline') }];

  withQueue(q, () => {
    const first = dispatchClaimNext('worker-a', 'ornith', opts);
    assert.ok(first, 'the first free lane gets an entry');
    assert.equal(first.taskId, 'BOOKS-FINANCE-1B', 'books, the top of the queue, is claimed first');
    assert.equal(pipelineFor(first, projects), path.join(dir, 'books-pipeline'), 'the claimed entry resolves to the books project');

    const second = dispatchClaimNext('worker-b', 'ornith', opts);
    assert.equal(second.taskId, 'AM-PREMIUM-1', 'the next lane takes the first agent-manager entry, premium or not, in queue order');
    assert.equal(pipelineFor(second, projects), path.join(dir, 'am-pipeline'));

    const third = dispatchClaimNext('worker-c', 'ornith', opts);
    assert.equal(third.taskId, 'AM-PREMIUM-2', 'queue order is kept: no premium reorder');

    const fourth = dispatchClaimNext('worker-d', 'ornith', opts);
    assert.equal(fourth.taskId, 'AM-PLAIN-3');

    assert.equal(dispatchClaimNext('worker-e', 'ornith', opts), null, 'nothing left to claim');
  });
});

test('a claimed books entry is held by its lane, not re-claimed while its heartbeat is fresh', () => {
  const dir = tmp();
  const q = path.join(dir, 'dispatch-queue.json');
  const { entries } = fixtureQueue(dir);
  fs.writeFileSync(q, JSON.stringify(entries));
  const now = Date.parse('2026-12-08T12:00:00Z');
  const opts = { instancesDir: dir, now, laneLookup: () => null, nodeLastSeen: () => new Date(now).toISOString() };
  withQueue(q, () => {
    assert.equal(dispatchClaimNext('worker-a', 'ornith', opts).taskId, 'BOOKS-FINANCE-1B');
    assert.equal(dispatchClaimNext('worker-b', 'ornith', opts).taskId, 'AM-PREMIUM-1');
  });
});
