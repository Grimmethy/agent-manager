'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// The real sweep on inconclusive-review records (see lib/inconclusive-review-retry.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { rejectRetryCheck } = require('./reject-retry-check.js');

function setup(extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inconclusive-retry-'));
  const dir = (state) => path.join(root, 'queue', state);
  fs.mkdirSync(dir('blocked'), { recursive: true });
  const task = {
    id: 't1', source: 'deep_dive', history: [], blockedStage: 'review', blockedReason: 'Ungrounded draft: cites nothing',
    reviewInconclusive: true, planResponse: 'the plan', implementResponse: 'the draft', ...extra,
  };
  fs.writeFileSync(path.join(dir('blocked'), 't1.json'), JSON.stringify(task));
  const sweep = () => rejectRetryCheck({
    pipelineDir: root, blockedDir: dir('blocked'), pendingDir: dir('pending'),
    needsClarificationDir: dir('needs-clarification'), recordModelOutcome: () => {},
  });
  const read = (state) => JSON.parse(fs.readFileSync(path.join(dir(state), 't1.json'), 'utf8'));
  const exists = (state) => fs.existsSync(path.join(dir(state), 't1.json'));
  return { dir, sweep, read, exists };
}
const events = (task, stage) => task.history.filter((h) => h.stage === stage);

test('an inconclusive review goes back to review once, counted, with its draft', () => {
  const { sweep, read, exists } = setup();

  assert.equal(sweep().requeued, 1);
  assert.equal(sweep().requeued, 0);

  assert.ok(!exists('blocked'));
  assert.ok(!exists('pending'), 'no redraft');
  const task = read('review');
  assert.equal(task.status, 'needs-review');
  assert.equal(task.localRejectCount, 1);
  assert.equal(task.planResponse, 'the plan');
  assert.equal(task.implementResponse, 'the draft');
  assert.equal(task.reviewInconclusive, undefined);
  assert.equal(task.blockedStage, undefined);
  assert.equal(events(task, 'review-inconclusive-retry').length, 1);
  assert.match(task.groundingWarnings[0], /cites nothing/);
});

test('a second inconclusive result carries the count forward', () => {
  const { sweep, read } = setup({ localRejectCount: 1 });

  assert.equal(sweep().requeued, 1);
  assert.equal(read('review').localRejectCount, 2);
});

test('at the cap it escalates to needs-clarification, once', () => {
  const { sweep, read, exists } = setup({ localRejectCount: 2 });

  assert.equal(sweep().exhausted, 1);
  assert.equal(sweep().exhausted, 0);

  assert.ok(!exists('blocked'));
  assert.ok(!exists('review'));
  const task = read('needs-clarification');
  assert.equal(task.needsClarification.reason, 'inconclusive-review');
  assert.match(task.needsClarification.openQuestions, /inconclusive and the retry cap was reached \(2\/2/);
  assert.equal(events(task, 'needs-clarification').length, 1);
});

test('with no draft to review it is requeued for one, still counted', () => {
  const { sweep, read, exists } = setup({ implementResponse: '' });

  assert.equal(sweep().requeued, 1);
  assert.ok(!exists('review'));
  assert.equal(read('pending').localRejectCount, 1);
});

test('a genuine review reject is still redrafted, not re-reviewed', () => {
  const { sweep, read, exists } = setup({ reviewInconclusive: false });

  assert.equal(sweep().requeued, 1);
  assert.ok(!exists('review'));
  const task = read('pending');
  assert.equal(task.localRejectCount, 1);
  assert.equal(task.implementResponse, undefined);
  assert.equal(events(task, 'review-inconclusive-retry').length, 0);
});
