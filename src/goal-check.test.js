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

test('a second check of the same item appends a row and keeps the first row unchanged', () => {
  const d = dir();
  const { item } = gc.onFeatureCompletedGoalCheck('f1', { pipelineDir: d, sources: src(['a']) });
  gc.recordResult({ pipelineDir: d, result: { itemId: item.id, verdict: 'not connected', unmetSentence: 'Do Y.', proof: { kind: 'run', text: 'no caller' } } });
  const first = gc.readStore(d).results[0];
  gc.recordResult({ pipelineDir: d, result: { itemId: item.id, verdict: 'works', proof: { kind: 'run', text: 'caller ok' } } });
  const s = gc.readStore(d);
  assert.equal(s.results.length, 2);
  assert.deepEqual(s.results[0], first);
  assert.equal(s.results[1].verdict, 'works');
  assert.equal(s.repairs.length, 1);
});

test('goal check reads only matching done records that have a merge time', () => {
  const d = dir();
  const done = path.join(d, 'queue', 'done');
  fs.mkdirSync(done, { recursive: true });
  fs.writeFileSync(path.join(done, 'p1.json'), JSON.stringify({ id: 'p1', featureSlug: 'f1', featureName: 'Pretty F', mergedAt: '2026-12-01T00:00:00Z', promptContext: { rawText: 'Do X.' }, settings: [{ name: 'FLAG', value: 'on' }] }));
  fs.writeFileSync(path.join(done, 'p2.json'), JSON.stringify({ id: 'p2', featureSlug: 'other', featureName: 'Other', mergedAt: '2026-12-02T00:00:00Z', settings: [{ name: 'OTHER', value: 'x' }] }));
  fs.writeFileSync(path.join(done, 'p3.json'), JSON.stringify({ id: 'p3', featureSlug: 'f1', settings: [{ name: 'NOMERGE', value: 'y' }] }));
  const r = gc.onFeatureCompletedGoalCheck('f1', { pipelineDir: d });
  assert.equal(r.queued, true);
  assert.deepEqual(r.item.mergedPieceIds, ['p1']);
  assert.deepEqual(r.item.settings, [{ name: 'FLAG', value: 'on', pieceId: 'p1' }]);
  assert.equal(r.item.featureName, 'Pretty F');
  assert.equal(r.item.requestText, 'Do X.');
});

test('a feature with no matching done records is queued with its id as name and empty text', () => {
  const d = dir();
  const done = path.join(d, 'queue', 'done');
  fs.mkdirSync(done, { recursive: true });
  fs.writeFileSync(path.join(done, 'p2.json'), JSON.stringify({ id: 'p2', featureSlug: 'other', mergedAt: '2026-12-02T00:00:00Z' }));
  fs.writeFileSync(path.join(done, 'bad.json'), 'null');
  const r = gc.onFeatureCompletedGoalCheck('f1', { pipelineDir: d });
  assert.equal(r.queued, true);
  assert.equal(r.item.featureName, 'f1');
  assert.equal(r.item.requestText, '');
  assert.deepEqual(r.item.mergedPieceIds, []);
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

const doneDir = (d) => {
  const p = path.join(d, 'queue', 'done');
  fs.mkdirSync(p, { recursive: true });
  return p;
};

test('goal check orders pieces by merge time, not by file name', () => {
  const d = dir();
  const done = doneDir(d);
  fs.writeFileSync(path.join(done, 'a.json'), JSON.stringify({ id: 'late', featureSlug: 'f1', featureName: 'Late', mergedAt: '2026-12-05T00:00:00Z', promptContext: { rawText: 'Late text.' }, settings: [{ name: 'LATE', value: 1 }] }));
  fs.writeFileSync(path.join(done, 'b.json'), JSON.stringify({ id: 'early', featureSlug: 'f1', featureName: 'Early', mergedAt: '2026-12-01T00:00:00Z', promptContext: { rawText: 'Early text.' }, settings: [{ name: 'EARLY', value: 2 }] }));
  const r = gc.onFeatureCompletedGoalCheck('f1', { pipelineDir: d });
  assert.equal(r.item.featureName, 'Early');
  assert.equal(r.item.requestText, 'Early text.');
  assert.deepEqual(r.item.mergedPieceIds, ['early', 'late']);
  assert.deepEqual(r.item.settings, [{ name: 'EARLY', value: 2, pieceId: 'early' }, { name: 'LATE', value: 1, pieceId: 'late' }]);
});

test('request text falls back to the plain requestText field when there is no promptContext', () => {
  const d = dir();
  fs.writeFileSync(path.join(doneDir(d), 'p1.json'), JSON.stringify({ id: 'p1', featureSlug: 'f1', mergedAt: '2026-12-01T00:00:00Z', requestText: 'Plain text.' }));
  const r = gc.onFeatureCompletedGoalCheck('f1', { pipelineDir: d });
  assert.equal(r.item.requestText, 'Plain text.');
});

test('promptContext rawText wins over the plain requestText field', () => {
  const d = dir();
  fs.writeFileSync(path.join(doneDir(d), 'p1.json'), JSON.stringify({ id: 'p1', featureSlug: 'f1', mergedAt: '2026-12-01T00:00:00Z', promptContext: { rawText: 'Rich text.' }, requestText: 'Plain text.' }));
  const r = gc.onFeatureCompletedGoalCheck('f1', { pipelineDir: d });
  assert.equal(r.item.requestText, 'Rich text.');
});

test('settings entries that are null or unnamed are skipped, and a non-array settings field is ignored', () => {
  const d = dir();
  const done = doneDir(d);
  fs.writeFileSync(path.join(done, 'p1.json'), JSON.stringify({ id: 'p1', featureSlug: 'f1', mergedAt: '2026-12-01T00:00:00Z', settings: [null, { value: 'lost' }, { name: 'KEEP', value: 'yes' }] }));
  fs.writeFileSync(path.join(done, 'p2.json'), JSON.stringify({ id: 'p2', featureSlug: 'f1', mergedAt: '2026-12-02T00:00:00Z', settings: { name: 'OBJECT', value: 1 } }));
  const r = gc.onFeatureCompletedGoalCheck('f1', { pipelineDir: d });
  assert.equal(r.queued, true);
  assert.deepEqual(r.item.mergedPieceIds, ['p1', 'p2']);
  assert.deepEqual(r.item.settings, [{ name: 'KEEP', value: 'yes', pieceId: 'p1' }]);
});

test('completion key ignores piece order and repeated ids', () => {
  assert.equal(gc.completionKey('f1', ['b', 'a', 'a']), gc.completionKey('f1', ['a', 'b']));
  assert.equal(gc.completionKey('f1', ['b', 'a', 'a']), 'f1:a,b');
  const d = dir();
  gc.onFeatureCompletedGoalCheck('f1', { pipelineDir: d, sources: src(['a', 'b']) });
  assert.equal(gc.onFeatureCompletedGoalCheck('f1', { pipelineDir: d, sources: src(['b', 'a', 'a']) }).duplicate, true);
  assert.equal(gc.readStore(d).items.length, 1);
});

test('a duplicate completion leaves the stored item unchanged', () => {
  const d = dir();
  gc.onFeatureCompletedGoalCheck('f1', { pipelineDir: d, sources: src(['a']) });
  const before = gc.readStore(d).items;
  const r = gc.onFeatureCompletedGoalCheck('f1', { pipelineDir: d, sources: src(['a', 'a']) });
  assert.equal(r.duplicate, true);
  assert.deepEqual(gc.readStore(d).items, before);
});

test('item ids count up per store and stay unique', () => {
  const d = dir();
  const a = gc.onFeatureCompletedGoalCheck('f1', { pipelineDir: d, sources: src(['a']) }).item;
  const b = gc.onFeatureCompletedGoalCheck('f1', { pipelineDir: d, sources: src(['a', 'b']) }).item;
  assert.equal(a.id, 'goal-check-f1-1');
  assert.equal(b.id, 'goal-check-f1-2');
  assert.notEqual(a.id, b.id);
});

test('a store holding only items reads back with empty results and repairs', () => {
  const d = dir();
  fs.mkdirSync(path.join(d, 'instances'), { recursive: true });
  fs.writeFileSync(path.join(d, 'instances', 'ceo-goal-checks.json'), JSON.stringify({ items: [{ id: 'x' }] }));
  const s = gc.readStore(d);
  assert.deepEqual(s.items, [{ id: 'x' }]);
  assert.deepEqual(s.results, []);
  assert.deepEqual(s.repairs, []);
  assert.deepEqual(gc.readStore(dir()), { items: [], results: [], repairs: [] });
});

test('a corrupt store file throws, and a missing pipeline folder is refused', () => {
  const d = dir();
  fs.mkdirSync(path.join(d, 'instances'), { recursive: true });
  fs.writeFileSync(path.join(d, 'instances', 'ceo-goal-checks.json'), '{not json');
  assert.throws(() => gc.readStore(d), SyntaxError);
  assert.throws(() => gc.readStore(undefined), /pipeline folder is required/);
});

test('a miss without its unmet sentence is refused, and switched off files one repair', () => {
  const d = dir();
  const { item } = gc.onFeatureCompletedGoalCheck('f1', { pipelineDir: d, sources: src(['a']) });
  assert.throws(() => gc.recordResult({ pipelineDir: d, result: { itemId: item.id, verdict: 'not connected', proof: { kind: 'run', text: 'x' } } }), /unmet sentence/);
  const { repair, result } = gc.recordResult({ pipelineDir: d, result: { itemId: item.id, verdict: 'switched off', unmetSentence: 'Do Y.', proof: { kind: 'run', text: 'flag is off' } } });
  assert.equal(result.verdict, 'switched off');
  assert.equal(repair.featureId, 'f1');
  assert.equal(gc.readStore(d).repairs.length, 1);
});

test('works without proof text is judged as could not check, and works with a run proof stays works', () => {
  const d = dir();
  const { item } = gc.onFeatureCompletedGoalCheck('f1', { pipelineDir: d, sources: src(['a']) });
  const none = gc.recordResult({ pipelineDir: d, result: { itemId: item.id, verdict: 'works' } });
  assert.equal(none.result.verdict, 'could not check');
  assert.match(none.result.unmetSentence, /not proof of works/);
  const run = gc.recordResult({ pipelineDir: d, result: { itemId: item.id, verdict: 'works', proof: { kind: 'run', text: 'caller ok' } } });
  assert.equal(run.result.verdict, 'works');
  assert.equal(run.repair, null);
});

test('the queued item names the goal-checker skill and the verdict list is fixed', () => {
  const d = dir();
  const { item } = gc.onFeatureCompletedGoalCheck('f1', { pipelineDir: d, sources: src(['a']) });
  assert.equal(item.skill, 'goal-checker');
  assert.equal(gc.SKILL, 'goal-checker');
  assert.deepEqual(gc.VERDICTS, ['works', 'partly works', 'not connected', 'switched off', 'could not check']);
});
