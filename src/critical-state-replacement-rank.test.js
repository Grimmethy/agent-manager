// Ranking of a critical task whose work was replaced: the open end of its replaced-by chain takes the original item's place.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cs = require('./critical-state.js');

// A temp pipeline dir with queue/pending holding one record per entry; links are optional.
function makePipeline(records) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-rank-'));
  fs.mkdirSync(path.join(dir, 'queue', 'pending'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'queue', 'done'), { recursive: true });
  for (const [id, links] of Object.entries(records)) {
    const record = { id, title: id, status: 'pending' };
    if (links) record.links = links;
    fs.writeFileSync(path.join(dir, 'queue', 'pending', `${id}.json`), JSON.stringify(record));
  }
  return dir;
}

const replacedBy = (taskId) => [{ kind: 'replaced-by', taskId }];

test('open replacement ranks at the original item place', () => {
  const pipelineDir = makePipeline({ 'orig-task': replacedBy('repl-task'), 'repl-task': null, 'other-task': null });
  const list = [{ type: 'task', id: 'orig-task' }];
  const ctx = { pipelineDir };
  const repl = { id: 'repl-task' };
  const other = { id: 'other-task' };
  assert.equal(cs.criticalRank(repl, list, ctx), 0);
  assert.equal(cs.criticalRank(other, list, ctx), Infinity);
  assert.equal(cs.compareCriticalRank(cs.criticalRank(repl, list, ctx), cs.criticalRank(other, list, ctx)), -1);
});

test('the replaced original no longer matches when its chain ends in an open task', () => {
  const pipelineDir = makePipeline({ 'orig-task': replacedBy('repl-task'), 'repl-task': null });
  const list = [{ type: 'task', id: 'orig-task' }];
  assert.equal(cs.criticalRank({ id: 'orig-task' }, list, { pipelineDir }), Infinity);
});

test('a record with no replaced-by link is ranked as before', () => {
  const pipelineDir = makePipeline({ 'orig-task': null, 'repl-task': null });
  const list = [{ type: 'task', id: 'orig-task' }];
  const ctx = { pipelineDir };
  assert.equal(cs.criticalRank({ id: 'orig-task' }, list, ctx), 0);
  assert.equal(cs.criticalRank({ id: 'repl-task' }, list, ctx), Infinity);
  assert.equal(cs.isCritical({ id: 'orig-task' }, list[0], ctx), true);
  assert.equal(cs.isCritical({ id: 'repl-task' }, list[0], ctx), false);
});

test('a loop falls back to the original item id', () => {
  const pipelineDir = makePipeline({ 'orig-task': replacedBy('repl-task'), 'repl-task': replacedBy('orig-task') });
  const list = [{ type: 'task', id: 'orig-task' }];
  const ctx = { pipelineDir };
  assert.equal(cs.criticalRank({ id: 'orig-task' }, list, ctx), 0);
  assert.equal(cs.criticalRank({ id: 'repl-task' }, list, ctx), Infinity);
});

test('a missing link target falls back to the original item id', () => {
  const pipelineDir = makePipeline({ 'orig-task': replacedBy('ghost-task') });
  const list = [{ type: 'task', id: 'orig-task' }];
  const ctx = { pipelineDir };
  assert.equal(cs.criticalRank({ id: 'orig-task' }, list, ctx), 0);
  assert.equal(cs.criticalRank({ id: 'ghost-task' }, list, ctx), Infinity);
});

// The open replacement takes the original's list index, not 0: a mutant that always returns 0 fails here.
test('an open replacement of the item at list index 1 ranks at 1', () => {
  const pipelineDir = makePipeline({ 'orig-task': replacedBy('repl-task'), 'repl-task': null, 'other-task': null });
  const list = [{ type: 'task', id: 'other-task' }, { type: 'task', id: 'orig-task' }];
  const ctx = { pipelineDir };
  assert.equal(cs.criticalRank({ id: 'repl-task' }, list, ctx), 1);
  assert.equal(cs.criticalRank({ id: 'other-task' }, list, ctx), 0);
});

// Two hops: the walk must follow orig -> mid -> end, not stop after one hop.
test('a two-hop replaced-by chain ranks the open end at the original place', () => {
  const pipelineDir = makePipeline({ 'orig-task': replacedBy('mid-task'), 'mid-task': replacedBy('end-task'), 'end-task': null });
  const list = [{ type: 'task', id: 'orig-task' }];
  const ctx = { pipelineDir };
  assert.equal(cs.criticalRank({ id: 'end-task' }, list, ctx), 0);
  assert.equal(cs.criticalRank({ id: 'orig-task' }, list, ctx), Infinity);
});

// Comparison signs: a lower rank sorts first, and equal ranks compare 0.
test('compareCriticalRank orders ranks in both directions and returns 0 for equal ranks', () => {
  assert.equal(cs.compareCriticalRank(Infinity, 0), 1);
  assert.equal(cs.compareCriticalRank(0, 0), 0);
  assert.equal(cs.compareCriticalRank(0, Infinity), -1);
});
