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

test('buildManagerReport puts finished, stalled and waiting records in their lists', () => {
  const report = buildManagerReport([finishedRecord, stalledRecord, waitingRecord]);
  assert.equal(report.finished.length, 1);
  assert.ok(report.finished[0].startsWith('question-a:'));
  assert.equal(report.stalled.length, 1);
  assert.ok(report.stalled[0].startsWith('question-b:'));
  assert.equal(report.waiting.length, 1);
  assert.ok(report.waiting[0].startsWith('question-c:'));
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
