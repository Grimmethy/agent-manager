'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { applyNcTriageVerdict, RETIRE_STAGE, DECLINED_STAGE, FRESH_ESCALATION_REASON } = require('./nc-triage-retire-apply.js');

function makeQueue() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-retire-'));
  const queueDir = path.join(root, 'queue');
  fs.mkdirSync(path.join(queueDir, 'needs-clarification'), { recursive: true });
  return queueDir;
}

function makeTask(id, extra) {
  return Object.assign({
    id,
    title: id,
    ncTriageReviewedAt: '2026-01-01T00:00:00.000Z',
    history: [{ stage: 'needs-clarification', at: '2025-12-31T00:00:00.000Z' }],
    stalenessFlag: { reason: 'nc-triage-invalid-premise', disposition: 'retire', confidence: 'medium', at: '2026-01-01T00:00:00.000Z', evidence: 'x' },
  }, extra || {});
}

function writeTask(queueDir, task) {
  const p = path.join(queueDir, 'needs-clarification', task.id + '.json');
  fs.writeFileSync(p, JSON.stringify(task));
  return p;
}

function ctxFor(queueDir, srcPath, extra) {
  return Object.assign({ queueDir, srcPath, checkedPaths: ['src/a.js'] }, extra || {});
}

function declineCount(file) {
  const t = JSON.parse(fs.readFileSync(file, 'utf8'));
  return t.history.filter((h) => h.stage === DECLINED_STAGE).length;
}

test('retire with no fresh escalation moves the file, sets fields and logs an event with checkedPaths and flag', () => {
  const queueDir = makeQueue();
  const task = makeTask('t-retire');
  const src = writeTask(queueDir, task);
  const res = applyNcTriageVerdict(task, 'retire', ctxFor(queueDir, src));
  assert.equal(res.ok, true);
  assert.equal(res.action, 'retired');
  assert.equal(fs.existsSync(src), false);
  const dest = path.join(queueDir, 'done', '_archived_no_action', 't-retire.json');
  const moved = JSON.parse(fs.readFileSync(dest, 'utf8'));
  assert.equal(moved.ncTriageDecision, 'retired-stale-premise');
  assert.equal(moved.manualArchive.from, 'needs-clarification');
  assert.ok(moved.manualArchive.reason);
  const ev = moved.history.find((h) => h.stage === RETIRE_STAGE);
  assert.ok(ev);
  const detail = JSON.parse(ev.detail);
  assert.deepEqual(detail.checkedPaths, ['src/a.js']);
  assert.equal(detail.flag.disposition, 'retire');
});

test('retire with a fresh escalation since review is declined and the file stays in place', () => {
  const queueDir = makeQueue();
  const task = makeTask('t-fresh', { history: [{ stage: 'needs-clarification', at: '2026-02-01T00:00:00.000Z' }] });
  const src = writeTask(queueDir, task);
  const res = applyNcTriageVerdict(task, 'retire', ctxFor(queueDir, src));
  assert.equal(res.ok, true);
  assert.equal(res.action, 'declined');
  assert.equal(fs.existsSync(src), true);
  assert.equal(fs.existsSync(path.join(queueDir, 'done', '_archived_no_action', 't-fresh.json')), false);
  const onDisk = JSON.parse(fs.readFileSync(src, 'utf8'));
  const last = onDisk.history[onDisk.history.length - 1];
  assert.equal(last.stage, DECLINED_STAGE);
  assert.equal(last.detail, FRESH_ESCALATION_REASON);
});

test('repeated declines: same reason appends once, a new reason appends again, same reason on another task appends', () => {
  const queueDir = makeQueue();
  const t1 = makeTask('t-dedupe');
  const src1 = writeTask(queueDir, t1);
  applyNcTriageVerdict(t1, 'decline', ctxFor(queueDir, src1, { declineReason: 'still-open' }));
  applyNcTriageVerdict(t1, 'decline', ctxFor(queueDir, src1, { declineReason: 'still-open' }));
  assert.equal(declineCount(src1), 1);
  applyNcTriageVerdict(t1, 'decline', ctxFor(queueDir, src1, { declineReason: 'other-reason' }));
  assert.equal(declineCount(src1), 2);
  applyNcTriageVerdict(t1, 'decline', ctxFor(queueDir, src1, { declineReason: 'other-reason' }));
  assert.equal(declineCount(src1), 2);
  const t2 = makeTask('t-other');
  const src2 = writeTask(queueDir, t2);
  applyNcTriageVerdict(t2, 'decline', ctxFor(queueDir, src2, { declineReason: 'still-open' }));
  assert.equal(declineCount(src2), 1);
});

test('apply path completes with setTimeout and setInterval replaced by throwing stubs', () => {
  const queueDir = makeQueue();
  const task = makeTask('t-timers');
  const src = writeTask(queueDir, task);
  const origT = globalThis.setTimeout;
  const origI = globalThis.setInterval;
  globalThis.setTimeout = () => { throw new Error('timer used'); };
  globalThis.setInterval = () => { throw new Error('timer used'); };
  let res;
  try {
    res = applyNcTriageVerdict(task, 'retire', ctxFor(queueDir, src));
  } finally {
    globalThis.setTimeout = origT;
    globalThis.setInterval = origI;
  }
  assert.equal(res.ok, true);
});

test('unknown verdict and missing flag return errors and change nothing', () => {
  const queueDir = makeQueue();
  const task = makeTask('t-bad');
  const src = writeTask(queueDir, task);
  const before = fs.readFileSync(src, 'utf8');
  const badVerdict = applyNcTriageVerdict(task, 'maybe', ctxFor(queueDir, src));
  assert.equal(badVerdict.ok, false);
  assert.ok(badVerdict.error.startsWith('unknown-verdict'));
  const noFlag = makeTask('t-noflag');
  delete noFlag.stalenessFlag;
  const src2 = writeTask(queueDir, noFlag);
  const res = applyNcTriageVerdict(noFlag, 'retire', ctxFor(queueDir, src2));
  assert.equal(res.ok, false);
  assert.equal(res.error, 'missing-flag');
  assert.equal(fs.readFileSync(src, 'utf8'), before);
  assert.equal(fs.existsSync(src2), true);
});
