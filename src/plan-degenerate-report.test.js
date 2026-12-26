'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// The plan-degenerate census must return rows only for degenerate plan attempts on the asked lane, carry planChars / capChars / overCap, print
// 'not recorded' for fields the record does not carry, never print plan.text, and count an unparseable file as skipped instead of throwing.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { planDegenerateReport, formatReport } = require('./plan-degenerate-report.js');
const { PLAN_TEXT_CAP } = require('./draft-attempt-record.js');

const SECRET_PLAN_TEXT = 'SECRET-PLAN-BODY-do-not-print';

function queue() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pdr-'));
  const dir = path.join(root, 'queue', 'blocked');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeTask(dir, name, task) {
  fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(task));
}

test('taskId is the record id, and falls back to the file name when the record has no id', () => {
  const dir = queue();
  const attempt = { attemptNo: 1, lane: 'worker-p40', outcome: 'error', plan: { chars: 0, degenerate: 'x', attempts: 1 } };
  writeTask(dir, 'file-name-a', { id: 'record-id-a', draftAttempts: [attempt] });
  writeTask(dir, 'file-name-b', { draftAttempts: [attempt] });
  const report = planDegenerateReport({ queueDirs: [dir] });
  assert.equal(report.rows.length, 2);
  assert.ok(report.rows.some((r) => r.taskId === 'record-id-a'), 'record id not used as taskId');
  assert.ok(report.rows.some((r) => r.taskId === 'file-name-b'), 'file name not used as fallback taskId');
});

test('returns rows only for degenerate attempts on the asked lane, with planChars equal to plan.chars', () => {
  const dir = queue();
  writeTask(dir, 't-p40', {
    id: 't-p40',
    draftAttempts: [
      { attemptNo: 1, lane: 'worker-p40', outcome: 'error', plan: { chars: 0, degenerate: 'empty/truncated', attempts: 3 } },
      { attemptNo: 2, lane: 'worker-p40', outcome: 'succeeded', plan: { chars: 1200, text: SECRET_PLAN_TEXT, attempts: 1 } },
    ],
  });
  writeTask(dir, 't-3090', {
    id: 't-3090',
    draftAttempts: [
      { attemptNo: 1, lane: 'worker-3090', outcome: 'error', plan: { chars: 0, degenerate: 'empty/truncated', attempts: 2 } },
    ],
  });
  const report = planDegenerateReport({ queueDirs: [dir] });
  assert.equal(report.rows.length, 1);
  assert.equal(report.rows[0].taskId, 't-p40');
  assert.equal(report.rows[0].attemptNo, 1);
  assert.equal(report.rows[0].planChars, 0);
  assert.equal(report.rows[0].planAttempts, 3);
});

test('each row carries capChars and overCap = planChars >= capChars, and marks thinking and promptChars not recorded', () => {
  const dir = queue();
  writeTask(dir, 't-big', {
    id: 't-big',
    draftAttempts: [
      { attemptNo: 1, lane: 'worker-p40', outcome: 'error', plan: { chars: PLAN_TEXT_CAP, degenerate: 'x', attempts: 1 } },
      { attemptNo: 2, lane: 'worker-p40', outcome: 'error', plan: { chars: PLAN_TEXT_CAP - 1, degenerate: 'x', attempts: 1 } },
    ],
  });
  const report = planDegenerateReport({ queueDirs: [dir], capChars: PLAN_TEXT_CAP });
  assert.equal(report.rows.length, 2);
  assert.equal(report.rows[0].capChars, PLAN_TEXT_CAP);
  assert.equal(report.rows[0].overCap, true);
  assert.equal(report.rows[1].overCap, false);
  assert.equal(report.rows[0].thinking, 'not recorded');
  assert.equal(report.rows[0].promptChars, 'not recorded');
});

test('rendered output never contains plan.text and an unparseable file is counted as skipped without throwing', () => {
  const dir = queue();
  writeTask(dir, 't-text', {
    id: 't-text',
    draftAttempts: [
      { attemptNo: 1, lane: 'worker-p40', outcome: 'error', plan: { chars: 0, degenerate: 'empty/truncated', attempts: 1, text: SECRET_PLAN_TEXT } },
    ],
  });
  fs.writeFileSync(path.join(dir, 'broken.json'), '{ not json');
  const report = planDegenerateReport({ queueDirs: [dir] });
  assert.equal(report.skipped, 1);
  assert.equal(report.rows.length, 1);
  const out = formatReport(report);
  assert.ok(!out.includes(SECRET_PLAN_TEXT), 'plan.text leaked into the report');
  assert.match(out, /skipped=1/);
});

test('an attempt with no lane is counted as unknownLane and not guessed into a row', () => {
  const dir = queue();
  writeTask(dir, 't-nolane', {
    id: 't-nolane',
    draftAttempts: [
      { attemptNo: 1, outcome: 'error', plan: { chars: 0, degenerate: 'empty/truncated', attempts: 1 } },
    ],
  });
  const report = planDegenerateReport({ queueDirs: [dir] });
  assert.equal(report.rows.length, 0);
  assert.equal(report.unknownLane, 1);
});
