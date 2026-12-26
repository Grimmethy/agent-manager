'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { classifyOpenQuestions, classifyRecords, applyChanges } = require('./nc-relabel-catchup.js');
const { DESIGN_DECISION, EXHAUSTION_REASONS } = require('./nc-reasons.js');

function mktemp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nc-relabel-'));
}

function writeRecord(pipelineDir, id, reason, openQuestions, history = []) {
  const dir = path.join(pipelineDir, 'queue', 'needs-clarification');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.json`);
  const data = {
    id,
    source: 'adhoc',
    domain: 'adhoc',
    needsClarification: { reason, openQuestions },
    history,
  };
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
  return file;
}

test('classifyOpenQuestions: decompose-plan-rejected', () => {
  assert.equal(
    classifyOpenQuestions('The decompose plan was rejected by review 3 times'),
    'decompose-plan-rejected'
  );
});

test('classifyOpenQuestions: apply-failed', () => {
  assert.equal(
    classifyOpenQuestions('An apply failure survived 5 automatic redraft attempts'),
    'apply-failed'
  );
});

test('classifyOpenQuestions: review-exhausted (could not get)', () => {
  assert.equal(
    classifyOpenQuestions('The automated handler could not get this past review after 3 attempts'),
    'review-exhausted'
  );
});

test('classifyOpenQuestions: review-exhausted (could not render)', () => {
  assert.equal(
    classifyOpenQuestions('The automated handler could not render a verdict that passed'),
    'review-exhausted'
  );
});

test('classifyOpenQuestions: worker RESOLUTION text is unchanged', () => {
  assert.equal(
    classifyOpenQuestions('RESOLUTION: needs-human-decision'),
    null
  );
});

test('classifyOpenQuestions: null text returns null', () => {
  assert.equal(classifyOpenQuestions(null), null);
});

test('classifyOpenQuestions: empty text returns null', () => {
  assert.equal(classifyOpenQuestions(''), null);
});

test('classifyRecords: identifies design-decision records needing relabel', () => {
  const pipelineDir = mktemp();
  try {
    writeRecord(pipelineDir, 'task-1', DESIGN_DECISION, 'The decompose plan was rejected by review 2 times');
    writeRecord(pipelineDir, 'task-2', DESIGN_DECISION, 'An apply failure survived 3 attempts');
    writeRecord(pipelineDir, 'task-3', 'review-exhausted', 'some text'); // already correct
    writeRecord(pipelineDir, 'task-4', DESIGN_DECISION, 'RESOLUTION: needs-human-decision'); // worker text

    const result = classifyRecords(pipelineDir);
    assert.equal(result.changes.length, 2);
    assert.equal(result.unchanged, 2);
    assert.equal(result.parseErrors, 0);

    const paths = result.changes.map((c) => path.basename(c.path)).sort();
    assert.deepEqual(paths, ['task-1.json', 'task-2.json']);
  } finally {
    fs.rmSync(pipelineDir, { recursive: true, force: true });
  }
});

test('classifyRecords: skips unparseable files', () => {
  const pipelineDir = mktemp();
  try {
    const dir = path.join(pipelineDir, 'queue', 'needs-clarification');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'bad.json'), 'not json');
    writeRecord(pipelineDir, 'good.json', DESIGN_DECISION, 'The decompose plan was rejected by review 1 time');

    const result = classifyRecords(pipelineDir);
    assert.equal(result.parseErrors, 1);
    assert.equal(result.changes.length, 1);
  } finally {
    fs.rmSync(pipelineDir, { recursive: true, force: true });
  }
});

test('applyChanges: writes file with new reason and history event', () => {
  const pipelineDir = mktemp();
  try {
    const file = writeRecord(pipelineDir, 'task-1', DESIGN_DECISION, 'The decompose plan was rejected by review 2 times');
    const changes = classifyRecords(pipelineDir).changes;
    assert.equal(changes.length, 1);

    applyChanges(changes);

    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(data.needsClarification.reason, 'decompose-plan-rejected');
    assert.equal(data.history.length, 1);
    assert.equal(data.history[0].stage, 'advisory');
    assert.ok(data.history[0].detail.includes('decompose-plan-rejected'));
    assert.ok(data.history[0].detail.includes('nc-relabel-catchup'));
  } finally {
    fs.rmSync(pipelineDir, { recursive: true, force: true });
  }
});

test('idempotent: second applyChanges call does not change history length', () => {
  const pipelineDir = mktemp();
  try {
    const file = writeRecord(pipelineDir, 'task-1', DESIGN_DECISION, 'The decompose plan was rejected by review 2 times');
    const changes = classifyRecords(pipelineDir).changes;
    applyChanges(changes);

    const mtime1 = fs.statSync(file).mtimeMs;

    // Second run: no changes (reason is no longer design-decision)
    const changes2 = classifyRecords(pipelineDir).changes;
    assert.equal(changes2.length, 0);

    // File should be unchanged
    const mtime2 = fs.statSync(file).mtimeMs;
    assert.equal(mtime1, mtime2);
  } finally {
    fs.rmSync(pipelineDir, { recursive: true, force: true });
  }
});

test('full workflow: dry-run then apply', () => {
  const pipelineDir = mktemp();
  try {
    writeRecord(pipelineDir, 'task-1', DESIGN_DECISION, 'The automated handler could not get this past review');
    writeRecord(pipelineDir, 'task-2', DESIGN_DECISION, 'An apply failure survived 4 attempts');
    writeRecord(pipelineDir, 'task-3', 'other-reason', 'text');

    // Dry-run
    const dryResult = classifyRecords(pipelineDir);
    assert.equal(dryResult.changes.length, 2);
    assert.equal(dryResult.unchanged, 1);

    // Apply
    applyChanges(dryResult.changes);

    // Verify
    const data1 = JSON.parse(fs.readFileSync(path.join(pipelineDir, 'queue', 'needs-clarification', 'task-1.json'), 'utf8'));
    const data2 = JSON.parse(fs.readFileSync(path.join(pipelineDir, 'queue', 'needs-clarification', 'task-2.json'), 'utf8'));
    const data3 = JSON.parse(fs.readFileSync(path.join(pipelineDir, 'queue', 'needs-clarification', 'task-3.json'), 'utf8'));

    assert.equal(data1.needsClarification.reason, 'review-exhausted');
    assert.equal(data2.needsClarification.reason, 'apply-failed');
    assert.equal(data3.needsClarification.reason, 'other-reason'); // unchanged

    assert.equal(data1.history.length, 1);
    assert.equal(data2.history.length, 1);
  } finally {
    fs.rmSync(pipelineDir, { recursive: true, force: true });
  }
});
