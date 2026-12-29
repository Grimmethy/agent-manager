'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildManagerReport, writeManagerReport, REPORT_FILE } = require('../src/manager-report.js');
const { settle } = require('../src/question.js');

const now = new Date().toISOString();
const finishedRecord = {
  id: 'question-a', source: 'role_question', title: 'Answered one',
  question: { fromRole: 'dev', chatId: '', holder: 'owner', state: 'answered', filedAt: now, since: now, passes: [], answer: { text: 'yes', by: 'owner', at: now } },
};
const stalledRecord = {
  id: 'question-b', source: 'role_question', title: 'Stalled one',
  question: { fromRole: 'dev', chatId: '', holder: 'manager', state: 'waiting', filedAt: now, since: now, passes: [], answer: null, stalledTask: { id: 'FF-9', stage: 'blocked' } },
};
const waitingRecord = {
  id: 'question-c', source: 'role_question', title: 'Waiting one',
  question: { fromRole: 'dev', chatId: '', holder: 'manager', state: 'waiting', filedAt: now, since: now, passes: [], answer: null },
};

// Test helper: a question record with the given id, title and question fields (defaults filled in).
function rec(id, title, question) {
  return {
    id, source: 'role_question', title,
    question: { fromRole: 'dev', chatId: '', holder: 'manager', filedAt: now, since: now, passes: [], answer: null, ...question },
  };
}

const EMPTY_REPORT = { finished: [], stalled: [], waiting: [] };

test('buildManagerReport puts finished, stalled and waiting records in their lists', () => {
  const report = buildManagerReport([finishedRecord, stalledRecord, waitingRecord]);
  assert.equal(report.finished.length, 1);
  assert.ok(report.finished[0].startsWith('question-a:'));
  assert.equal(report.stalled.length, 1);
  assert.ok(report.stalled[0].startsWith('question-b:'));
  assert.equal(report.waiting.length, 1);
  assert.ok(report.waiting[0].startsWith('question-c:'));
});

test('buildManagerReport gives exact lines for answered and closed records', () => {
  const movedOn = rec('question-d', 'Moved on', { state: 'closed', closed: { reason: 'r', by: 'claim-check', at: now } });
  const closed = rec('question-e', 'Closed one', { state: 'closed', closed: { reason: 'r', by: 'owner', at: now } });
  const report = buildManagerReport([finishedRecord, movedOn, closed]);
  assert.deepEqual(report.finished, [
    'question-a: Answered one (answered)',
    'question-d: Moved on (closed: the task moved on)',
    'question-e: Closed one (closed)',
  ]);
  assert.deepEqual(report.stalled, []);
  assert.deepEqual(report.waiting, []);
});

test('buildManagerReport gives exact stalled lines with missing stage or id', () => {
  const noFields = rec('question-f', 'Stalled no stage', { state: 'waiting', stalledTask: {} });
  const idOnly = rec('question-g', 'Stalled id only', { state: 'waiting', stalledTask: { id: 'FF-9' } });
  const stageOnly = rec('question-h', 'Stalled stage only', { state: 'waiting', stalledTask: { stage: 'review' } });
  const report = buildManagerReport([noFields, idOnly, stageOnly]);
  assert.deepEqual(report.stalled, [
    'question-f: Stalled no stage (stalled at unknown)',
    'question-g: Stalled id only (stalled at unknown on FF-9)',
    'question-h: Stalled stage only (stalled at review)',
  ]);
});

test('buildManagerReport gives the held-by-nobody line for a waiting record with no holder', () => {
  const noHolder = rec('question-i', 'Nobody holds', { state: 'waiting', holder: undefined });
  const report = buildManagerReport([noHolder]);
  assert.deepEqual(report.waiting, ['question-i: Nobody holds (held by nobody)']);
});

test('buildManagerReport normalises titles and caps them at 120 characters', () => {
  const spaced = rec('question-j', '  Line one\n\n  line   two  ', { state: 'answered' });
  const blank = rec('question-k', '   ', { state: 'answered' });
  const long = rec('question-l', 'x'.repeat(200), { state: 'answered' });
  const report = buildManagerReport([spaced, blank, long]);
  assert.deepEqual(report.finished, [
    'question-j: Line one line two (answered)',
    'question-k: untitled (answered)',
    `question-l: ${'x'.repeat(120)} (answered)`,
  ]);
});

test('buildManagerReport skips empty entries and a missing list', () => {
  const report = buildManagerReport([null, { id: 'question-z' }, finishedRecord]);
  assert.equal(report.finished.length, 1);
  assert.deepEqual(report.stalled, []);
  assert.deepEqual(report.waiting, []);
  assert.deepEqual(buildManagerReport(undefined), EMPTY_REPORT);
});

test('writeManagerReport writes one report file into the given directory', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-write-'));
  try {
    const target = writeManagerReport(dir, buildManagerReport([finishedRecord]));
    assert.equal(path.basename(target), REPORT_FILE);
    assert.deepEqual(fs.readdirSync(dir), [REPORT_FILE]);
    assert.match(fs.readFileSync(target, 'utf8'), /question-a: Answered one/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeManagerReport writes the exact layout, with none for empty sections', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-layout-'));
  try {
    const target = writeManagerReport(dir, EMPTY_REPORT);
    assert.equal(fs.readFileSync(target, 'utf8'), 'Finished\n- none\n\nStalled\n- none\n\nWaiting\n- none\n');
    const one = writeManagerReport(dir, buildManagerReport([finishedRecord]));
    assert.equal(fs.readFileSync(one, 'utf8'), 'Finished\n- question-a: Answered one (answered)\n\nStalled\n- none\n\nWaiting\n- none\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeManagerReport replaces the previous report instead of appending', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-overwrite-'));
  try {
    writeManagerReport(dir, buildManagerReport([finishedRecord]));
    const target = writeManagerReport(dir, buildManagerReport([waitingRecord]));
    assert.equal(fs.readFileSync(target, 'utf8'), 'Finished\n- none\n\nStalled\n- none\n\nWaiting\n- question-c: Waiting one (held by manager)\n');
    assert.deepEqual(fs.readdirSync(dir), [REPORT_FILE]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeManagerReport refuses an empty report directory', () => {
  assert.throws(() => writeManagerReport('', EMPTY_REPORT), /manager-report: a report directory is required/);
});

test('settle of a record into queue/done writes one report file', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-settle-'));
  try {
    const pending = path.join(root, 'queue', 'pending');
    fs.mkdirSync(pending, { recursive: true });
    const recordFile = path.join(pending, 'question-a.json');
    fs.writeFileSync(recordFile, JSON.stringify(finishedRecord));
    const reportDir = path.join(root, 'reports');
    settle(recordFile, { reportDir });
    assert.ok(fs.existsSync(path.join(root, 'queue', 'done', 'question-a.json')));
    assert.deepEqual(fs.readdirSync(reportDir), [REPORT_FILE]);
    assert.match(fs.readFileSync(path.join(reportDir, REPORT_FILE), 'utf8'), /question-a/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
