'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fileDesignQuestion } = require('./design-question-file.js');

// A temp pipeline dir and the options that keep the record in queue/questions/ and never touch a real dispatch queue.
function world() {
  const dirs = fs.mkdtempSync(path.join(os.tmpdir(), 'design-question-file-'));
  const questionOpts = { pipelineDir: dirs, workerRegistered: () => false, enqueue: () => {}, dequeue: () => {} };
  return { dirs, questionOpts };
}

// Count of .json records in the three waiting folders.
function waitingCount(dirs) {
  let n = 0;
  for (const folder of ['pending', 'questions', 'blocked']) {
    const dir = path.join(dirs, 'queue', folder);
    if (!fs.existsSync(dir)) continue;
    n += fs.readdirSync(dir).filter((f) => f.endsWith('.json')).length;
  }
  return n;
}

const park = (lastHistoryAt) => ({ id: 'HUB0001', project: 'agent-manager', stage: 'pending', reason: 'Use redis or in-memory?', critical: false, lastHistoryAt });

test('a first park on a design question files exactly one record', () => {
  const w = world();
  const r = fileDesignQuestion({ stalledTask: park('2026-12-01T10:00:00.000Z'), blockerType: 'design-question', dirs: w.dirs, questionOpts: w.questionOpts });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.filed, true);
  assert.strictEqual(waitingCount(w.dirs), 1);
});

test('a second filing of the same park adds no record', () => {
  const w = world();
  const args = { stalledTask: park('2026-12-01T10:00:00.000Z'), blockerType: 'design-question', dirs: w.dirs, questionOpts: w.questionOpts };
  fileDesignQuestion(args);
  const again = fileDesignQuestion(args);
  assert.deepStrictEqual([again.ok, again.filed, again.reason], [true, false, 'already-filed']);
  assert.strictEqual(waitingCount(w.dirs), 1);
});

test('a re-park with a new park time adds one record', () => {
  const w = world();
  fileDesignQuestion({ stalledTask: park('2026-12-01T10:00:00.000Z'), blockerType: 'design-question', dirs: w.dirs, questionOpts: w.questionOpts });
  const r = fileDesignQuestion({ stalledTask: park('2026-12-02T09:00:00.000Z'), blockerType: 'design-question', dirs: w.dirs, questionOpts: w.questionOpts });
  assert.strictEqual(r.filed, true);
  assert.strictEqual(waitingCount(w.dirs), 2);
});

test('a blocker that is not a design question files nothing and touches nothing', () => {
  const w = world();
  const r = fileDesignQuestion({ stalledTask: park('2026-12-01T10:00:00.000Z'), blockerType: 'infra-error', dirs: w.dirs, questionOpts: w.questionOpts });
  assert.deepStrictEqual([r.ok, r.filed, r.reason], [true, false, 'not-design-question']);
  assert.strictEqual(fs.existsSync(path.join(w.dirs, 'queue')), false);
});

test('a park with no lastHistoryAt returns a failure result and writes no record', () => {
  const w = world();
  const st = park(null);
  delete st.lastHistoryAt;
  const r = fileDesignQuestion({ stalledTask: st, blockerType: 'design-question', dirs: w.dirs, questionOpts: w.questionOpts });
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /lastHistoryAt is required/);
  assert.strictEqual(waitingCount(w.dirs), 0);
});
