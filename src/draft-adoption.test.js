'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { adoptUndeliverable, validateNotice } = require('./draft-adoption.js');

const SHA = 'a'.repeat(64);
const SHA2 = 'b'.repeat(64);
const DIFF = '--- a/src/x.js\n+++ b/src/x.js\n@@ -1 +1 @@\n-old\n+new\n';

function setup() {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-adoption-'));
  const calls = [];
  const fileTask = ({ title, description }) => {
    calls.push({ title, description });
    return { taskId: `ADHOC-${calls.length}` };
  };
  return { pipelineDir, calls, fileTask, cleanup: () => fs.rmSync(pipelineDir, { recursive: true, force: true }) };
}

function notice(over = {}) {
  return { taskId: 'T-1', draftSha: SHA, reason: 'HTTP 409 at 2026-01-01T00:00:00.000Z: no original record for this task', diff: DIFF, nodeId: 'node-a', ...over };
}

function run(ctx, status, n = notice()) {
  return adoptUndeliverable(n, {
    pipelineDir: ctx.pipelineDir,
    originalStatus: status,
    originalFile: status ? path.join(ctx.pipelineDir, 'queue', status, 'T-1.json') : undefined,
    fileTask: ctx.fileTask,
    now: () => 0,
  });
}

function ledgerOf(ctx) {
  return JSON.parse(fs.readFileSync(path.join(ctx.pipelineDir, 'queue', 'draft-adoption', 'ledger.json'), 'utf8'));
}

for (const status of ['needs-clarification', 'blocked', 'done']) {
  test(`files one reviewable task with the diff and a link for ${status}`, () => {
    const ctx = setup();
    try {
      const result = run(ctx, status);
      assert.equal(result.outcome, 'filed');
      assert.equal(ctx.calls.length, 1);
      assert.ok(ctx.calls[0].title.includes(status));
      assert.ok(ctx.calls[0].description.includes(DIFF));
      assert.ok(ctx.calls[0].description.includes(path.join('queue', status, 'T-1.json')));
    } finally { ctx.cleanup(); }
  });
}

test('a missing original records a drop with the reason and files nothing', () => {
  const ctx = setup();
  try {
    const result = run(ctx, null);
    assert.equal(result.outcome, 'dropped');
    assert.match(result.detail, /no original record/);
    assert.equal(ctx.calls.length, 0);
    assert.equal(ledgerOf(ctx)[`T-1:${SHA}`].outcome, 'dropped');
  } finally { ctx.cleanup(); }
});

test('an original in another status is skipped with a ledger line, not silently ignored', () => {
  const ctx = setup();
  try {
    const result = run(ctx, 'pending');
    assert.equal(result.outcome, 'skipped');
    assert.match(result.detail, /pending/);
    assert.equal(ctx.calls.length, 0);
    assert.equal(ledgerOf(ctx)[`T-1:${SHA}`].outcome, 'skipped');
  } finally { ctx.cleanup(); }
});

test('a repeated notice with the same task id and draft sha files nothing new', () => {
  const ctx = setup();
  try {
    assert.equal(run(ctx, 'done').outcome, 'filed');
    const again = run(ctx, 'done');
    assert.equal(again.outcome, 'duplicate');
    assert.equal(ctx.calls.length, 1);
  } finally { ctx.cleanup(); }
});

test('a new draft sha for the same task is a new notice and files again', () => {
  const ctx = setup();
  try {
    run(ctx, 'blocked');
    assert.equal(run(ctx, 'blocked', notice({ draftSha: SHA2 })).outcome, 'filed');
    assert.equal(ctx.calls.length, 2);
  } finally { ctx.cleanup(); }
});

test('a malformed notice is refused and writes nothing', () => {
  const ctx = setup();
  try {
    const result = adoptUndeliverable(notice({ draftSha: 'xyz' }), { pipelineDir: ctx.pipelineDir, originalStatus: 'done', fileTask: ctx.fileTask });
    assert.equal(result.outcome, 'invalid');
    assert.equal(ctx.calls.length, 0);
    assert.equal(fs.existsSync(path.join(ctx.pipelineDir, 'queue', 'draft-adoption')), false);
  } finally { ctx.cleanup(); }
});

test('validateNotice accepts a well-formed notice and names the bad field', () => {
  assert.equal(validateNotice(notice()), '');
  assert.match(validateNotice(notice({ taskId: '../x' })), /taskId/);
  assert.match(validateNotice(notice({ diff: 3 })), /diff/);
});
