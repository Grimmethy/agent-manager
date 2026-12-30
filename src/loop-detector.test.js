'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { update } = require('./queue-owner');
const { checkBeforeProcess } = require('./loop-detector');

// Each test gets its own temp pipeline dir; the real queue is never touched.
function setup(t, id = 'T-1') {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-detector-'));
  t.after(() => fs.rmSync(pipelineDir, { recursive: true, force: true }));
  const dir = path.join(pipelineDir, 'queue', 'pending');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ taskId: id, title: 'demo', status: 'pending' }));
  return { pipelineDir, id };
}

function noticeLines(pipelineDir) {
  const file = path.join(pipelineDir, 'queue', 'loop-notices.jsonl');
  if (!fs.existsSync(file)) return 0;
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length;
}

test('an unchanged item with the same outcome is skipped', (t) => {
  const { pipelineDir, id } = setup(t);
  update(id, {}, { pipelineDir, outcome: 'approved' });
  const r = checkBeforeProcess(id, 'approved', { pipelineDir });
  assert.deepEqual(r, { skip: true, reason: 'unchanged since last result' });
});

test('a different outcome proceeds', (t) => {
  const { pipelineDir, id } = setup(t);
  update(id, {}, { pipelineDir, outcome: 'approved' });
  assert.deepEqual(checkBeforeProcess(id, 'rejected', { pipelineDir }), { skip: false });
});

test('a requeue re-arms an unchanged item', (t) => {
  const { pipelineDir, id } = setup(t);
  update(id, {}, { pipelineDir, outcome: 'approved' });
  update(id, { requeued: true }, { pipelineDir });
  assert.deepEqual(checkBeforeProcess(id, 'approved', { pipelineDir }), { skip: false });
});

test('an edit re-arms an unchanged item', (t) => {
  const { pipelineDir, id } = setup(t);
  update(id, {}, { pipelineDir, outcome: 'approved' });
  update(id, { title: 'demo, edited' }, { pipelineDir });
  assert.deepEqual(checkBeforeProcess(id, 'approved', { pipelineDir }), { skip: false });
});

test('a merge-fix re-arms an unchanged item', (t) => {
  const { pipelineDir, id } = setup(t);
  update(id, {}, { pipelineDir, outcome: 'approved' });
  update(id, { mergeFixedFrom: 'abc123' }, { pipelineDir });
  assert.deepEqual(checkBeforeProcess(id, 'approved', { pipelineDir }), { skip: false });
});

test('exactly one notice is raised per unchanged sequence', (t) => {
  const { pipelineDir, id } = setup(t);
  update(id, {}, { pipelineDir, outcome: 'approved' });
  checkBeforeProcess(id, 'approved', { pipelineDir });
  checkBeforeProcess(id, 'approved', { pipelineDir });
  checkBeforeProcess(id, 'approved', { pipelineDir });
  assert.equal(noticeLines(pipelineDir), 1);

  // A change starts a new sequence; once it is unchanged again, one more notice.
  update(id, { title: 'demo, edited' }, { pipelineDir });
  update(id, {}, { pipelineDir, outcome: 'approved' });
  checkBeforeProcess(id, 'approved', { pipelineDir });
  checkBeforeProcess(id, 'approved', { pipelineDir });
  assert.equal(noticeLines(pipelineDir), 2);
});
