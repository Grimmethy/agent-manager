'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
// Tests for src/draft-rate-limit.js. No network: nothing here calls a model server. HOME and every state path are temp dirs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-rate-limit-'));
process.env.HOME = tmp;
const { parseRateLimit, sweepParkedPlanLimit } = require('./draft-rate-limit.js');

const NOW = Date.parse('2026-11-19T12:00:00Z');
const PLAN_LIMIT_BODY = { error: 'plan-limit', window: 'five-hour', message: 'five-hour limit reached', resetsAt: new Date(NOW + 3600 * 1000).toISOString() };

function queueRoot() {
  return fs.mkdtempSync(path.join(tmp, 'queue-'));
}
function writeTask(root, stage, task) {
  const dir = path.join(root, stage);
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, `${task.id}.json`);
  fs.writeFileSync(p, JSON.stringify(task, null, 2));
  return p;
}
function snapshot(root) {
  const out = {};
  for (const stage of fs.readdirSync(root)) {
    const dir = path.join(root, stage);
    for (const f of fs.readdirSync(dir)) out[`${stage}/${f}`] = fs.readFileSync(path.join(dir, f), 'utf8');
  }
  return out;
}

// --- parseRateLimit ---------------------------------------------------------

test('E: a 429 without the plan-limit body is not limited', () => {
  const r = parseRateLimit({ status: 429, body: { error: 'hourly token budget reached', resetsInSec: 166 }, now: NOW });
  assert.equal(r.limited, false);
  assert.equal(r.resetsAt, null);
});

test('E: a non-object input returns limited false', () => {
  assert.equal(parseRateLimit(null).limited, false);
  assert.equal(parseRateLimit('429').limited, false);
  assert.equal(parseRateLimit(undefined).limited, false);
});

test('plan-limit 429 is limited and keeps a future resetsAt', () => {
  const r = parseRateLimit({ status: 429, body: PLAN_LIMIT_BODY, now: NOW });
  assert.equal(r.limited, true);
  assert.equal(r.resetsAt, PLAN_LIMIT_BODY.resetsAt);
  assert.equal(r.window, 'five-hour');
  assert.equal(r.message, 'five-hour limit reached');
});

test('a past resetsAt becomes null', () => {
  const body = { ...PLAN_LIMIT_BODY, resetsAt: new Date(NOW - 60 * 1000).toISOString() };
  assert.equal(parseRateLimit({ status: 429, body, now: NOW }).resetsAt, null);
});

test('a non-string or unparseable resetsAt becomes null', () => {
  for (const resetsAt of [12345, null, undefined, 'not-a-date', {}]) {
    const body = { ...PLAN_LIMIT_BODY, resetsAt };
    const r = parseRateLimit({ status: 429, body, now: NOW });
    assert.equal(r.limited, true);
    assert.equal(r.resetsAt, null);
  }
});

// --- sweepParkedPlanLimit ---------------------------------------------------

test('G: the sweep moves a limited needs-clarification task and leaves a non-429 task alone', () => {
  const root = queueRoot();
  const limited = writeTask(root, 'needs-clarification', {
    id: 'plan-limited-1', stage: 'needs-clarification', draftFailureCount: 2, history: [],
    error: { status: 429, body: PLAN_LIMIT_BODY },
  });
  const clarify = writeTask(root, 'needs-clarification', {
    id: 'real-clarify-1', stage: 'needs-clarification', draftFailureCount: 1, history: [],
    error: { status: 200, body: { question: 'which file?' } },
  });
  const clarifyBefore = fs.readFileSync(clarify, 'utf8');

  const r = sweepParkedPlanLimit({ queueDir: root, now: NOW });
  assert.deepEqual(r.matched, ['plan-limited-1']);
  assert.deepEqual(r.unmatched.map((u) => u.id), ['real-clarify-1']);

  const movedPath = path.join(root, 'pending', 'plan-limited-1.json');
  assert.equal(fs.existsSync(limited), false);
  const moved = JSON.parse(fs.readFileSync(movedPath, 'utf8'));
  assert.equal(moved.stage, 'draft');
  assert.equal(moved.draftWait.reason, 'plan-limit');
  assert.equal(moved.draftWait.window, 'five-hour');
  assert.equal(moved.draftWait.resetsAt, PLAN_LIMIT_BODY.resetsAt);
  assert.equal(moved.draftWait.movedFrom, 'needs-clarification');
  assert.equal(moved.draftFailureCount, 2);

  assert.equal(fs.readFileSync(clarify, 'utf8'), clarifyBefore);
});

test('G: an unreadable task file is reported in unmatched and left in place', () => {
  const root = queueRoot();
  const bad = path.join(root, 'needs-clarification', 'broken.json');
  fs.mkdirSync(path.dirname(bad), { recursive: true });
  fs.writeFileSync(bad, '{not json');
  const r = sweepParkedPlanLimit({ queueDir: root, now: NOW });
  assert.deepEqual(r.matched, []);
  assert.equal(r.unmatched[0].id, 'broken');
  assert.equal(fs.existsSync(bad), true);
});

test('G: a text-only stored error is not moved and is reported as unmatched', () => {
  const root = queueRoot();
  writeTask(root, 'needs-clarification', {
    id: 'text-only-1', stage: 'needs-clarification', history: [],
    error: 'Ollama HTTP 429: {"error":"plan-limit"}',
  });
  const r = sweepParkedPlanLimit({ queueDir: root, now: NOW });
  assert.deepEqual(r.matched, []);
  assert.equal(r.unmatched[0].id, 'text-only-1');
  assert.equal(fs.existsSync(path.join(root, 'needs-clarification', 'text-only-1.json')), true);
});

test('H: a second sweep run changes no file bytes', () => {
  const root = queueRoot();
  writeTask(root, 'needs-clarification', {
    id: 'plan-limited-2', stage: 'needs-clarification', history: [],
    error: { status: 429, body: PLAN_LIMIT_BODY },
  });
  writeTask(root, 'needs-clarification', {
    id: 'real-clarify-2', stage: 'needs-clarification', history: [],
    error: { status: 200, body: {} },
  });
  sweepParkedPlanLimit({ queueDir: root, now: NOW });
  const afterFirst = snapshot(root);
  const second = sweepParkedPlanLimit({ queueDir: root, now: NOW });
  assert.deepEqual(second.matched, []);
  assert.deepEqual(snapshot(root), afterFirst);
});

test('mutation: a sweep that matches every task without parseRateLimit fails case G', () => {
  // Mutant: moves every needs-clarification task, ignoring the classifier.
  function naiveSweep(queueDir) {
    const srcDir = path.join(queueDir, 'needs-clarification');
    const dstDir = path.join(queueDir, 'pending');
    fs.mkdirSync(dstDir, { recursive: true });
    for (const f of fs.readdirSync(srcDir)) {
      fs.renameSync(path.join(srcDir, f), path.join(dstDir, f));
    }
  }
  const root = queueRoot();
  writeTask(root, 'needs-clarification', {
    id: 'plan-limited-3', stage: 'needs-clarification', history: [],
    error: { status: 429, body: PLAN_LIMIT_BODY },
  });
  const clarify = writeTask(root, 'needs-clarification', {
    id: 'real-clarify-3', stage: 'needs-clarification', history: [],
    error: { status: 200, body: {} },
  });
  naiveSweep(root);
  // Case G's assertion, applied to the mutant: the non-429 task must stay in needs-clarification.
  assert.throws(() => assert.equal(fs.existsSync(clarify), true), /AssertionError/);
});
