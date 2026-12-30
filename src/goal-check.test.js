'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const gc = require('./goal-check.js');

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'goalcheck-'));
const src = (pieces) => ({ featureName: 'F', requestText: 'Do X. Do Y.', mergedPieceIds: pieces, settings: [{ name: 'FLAG', value: 'on' }] });

test('one completion adds one item for the CEO and none for the dev manager', () => {
  const d = dir();
  const r = gc.onFeatureCompletedGoalCheck('f1', { pipelineDir: d, sources: src(['a', 'b']) });
  assert.equal(r.queued, true);
  const s = gc.readStore(d);
  assert.equal(s.items.length, 1);
  assert.equal(s.items[0].holder, 'ceo');
  assert.equal(s.items[0].featureName, 'F');
  assert.equal(s.items[0].requestText, 'Do X. Do Y.');
  assert.deepEqual(s.items[0].settings, [{ name: 'FLAG', value: 'on' }]);
  assert.equal(fs.existsSync(path.join(d, 'instances', 'dev-manager-work.json')), false);
});

test('repeat completion adds nothing; new pieces add one more', () => {
  const d = dir();
  gc.onFeatureCompletedGoalCheck('f1', { pipelineDir: d, sources: src(['a']) });
  assert.equal(gc.onFeatureCompletedGoalCheck('f1', { pipelineDir: d, sources: src(['a']) }).duplicate, true);
  gc.onFeatureCompletedGoalCheck('f1', { pipelineDir: d, sources: src(['a', 'c']) });
  assert.equal(gc.readStore(d).items.length, 2);
});

test('works with merge / test / checklist proof is could not check', () => {
  for (const kind of ['merge', 'test', 'checklist']) {
    const d = dir();
    const { item } = gc.onFeatureCompletedGoalCheck('f1', { pipelineDir: d, sources: src(['a']) });
    const { result, repair } = gc.recordResult({ pipelineDir: d, result: { itemId: item.id, verdict: 'works', proof: { kind, text: 'x' } } });
    assert.equal(result.verdict, 'could not check');
    assert.equal(repair, null);
  }
});

test('a miss stores sentence and proof and files one repair on the feature', () => {
  const d = dir();
  const { item } = gc.onFeatureCompletedGoalCheck('f1', { pipelineDir: d, sources: src(['a']) });
  const res = { itemId: item.id, verdict: 'not connected', unmetSentence: 'Do Y.', proof: { kind: 'run', text: 'no caller' } };
  gc.recordResult({ pipelineDir: d, result: res });
  gc.recordResult({ pipelineDir: d, result: res });
  const s = gc.readStore(d);
  assert.equal(s.repairs.length, 1);
  assert.equal(s.repairs[0].featureId, 'f1');
  assert.equal(s.results[0].unmetSentence, 'Do Y.');
  assert.equal(s.results[0].proof.text, 'no caller');
});

test('failed enqueue shows not checked; no result shows waiting; no timers in source', () => {
  const d = dir();
  const bad = gc.onFeatureCompletedGoalCheck('f9', { pipelineDir: path.join(d, 'x', 'queue-missing'), sources: undefined });
  assert.ok(bad.error);
  let view = gc.ceoGoalCheckView({ pipelineDir: d, completedFeatureIds: ['f9'] });
  assert.equal(gc.ceoLine('f9', view), 'f9: not checked');
  gc.onFeatureCompletedGoalCheck('f1', { pipelineDir: d, sources: src(['a']) });
  view = gc.ceoGoalCheckView({ pipelineDir: d, completedFeatureIds: ['f1'] });
  assert.equal(gc.ceoLine('f1', view), 'f1: waiting');
  const code = fs.readFileSync(path.join(__dirname, 'goal-check.js'), 'utf8');
  assert.doesNotMatch(code, /setInterval|setTimeout|sleep/);
});
