'use strict';
require('../test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// src/lib/grill-model.js and readFailureReport (src/lib/failure-reader.js) on temporary Feature Forge folders with .grill session files, a temporary pipeline
// folder of real record files and a temporary friction ledger (Feature Forge 'A Failures tab', FF-3).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { grillModelOfFeature, featureSlugOf, grillModelLookup, NONE, MIXED, NO_FEATURE } = require('./grill-model.js');
const { readFailureReport } = require('./failure-reader.js');

const NOW = Date.parse('2026-12-03T18:00:00Z');
const write = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof o === 'string' ? o : JSON.stringify(o)); };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'grill-model-'));

// features/<slug>/.grill/<id>.json and interview.md
function features(root) {
  const f = path.join(root, 'features');
  write(path.join(f, 'one-model', '.grill', 'chat-1.json'), { id: 'chat-1', provider: 'local', model: 'ornith:35b' });
  write(path.join(f, 'two-models', '.grill', 'chat-2.json'), { id: 'chat-2', provider: 'local', model: 'ornith:35b' });
  write(path.join(f, 'two-models', '.grill', 'chat-3.json'), { id: 'chat-3', provider: 'claude', account: 'claude-main' });
  write(path.join(f, 'two-models', 'interview.md'), '# Interview\n\n## Session 2026-12-03 07:36 (feature, chat chat-3)\n');
  write(path.join(f, 'two-unsaved', '.grill', 'chat-4.json'), { id: 'chat-4', provider: 'local', model: 'ornith:35b' });
  write(path.join(f, 'two-unsaved', '.grill', 'chat-5.json'), { id: 'chat-5', provider: 'claude', model: 'claude-opus-5-5' });
  write(path.join(f, 'two-unsaved', 'interview.md'), '# Interview\n\nno session named\n');
  write(path.join(f, 'no-grill', 'request.md'), 'a request');
  write(path.join(f, 'unreadable-grill', '.grill', 'broken.json'), 'not json');
  return f;
}

test('grillModelOfFeature: one model; two models with interview.md naming one; two models, none named = mixed; no Grill (or no readable session) = none', () => {
  const f = features(tmp());
  assert.strictEqual(grillModelOfFeature(path.join(f, 'one-model')), 'local/ornith:35b');
  assert.strictEqual(grillModelOfFeature(path.join(f, 'two-models')), 'claude/unknown');   // the claude session records no model field
  assert.strictEqual(grillModelOfFeature(path.join(f, 'two-unsaved')), MIXED);
  assert.strictEqual(grillModelOfFeature(path.join(f, 'no-grill')), NONE);
  assert.strictEqual(grillModelOfFeature(path.join(f, 'unreadable-grill')), NONE);   // a .grill folder with no readable session
});

test('featureSlugOf: promptContext.raisedFrom, the record raisedFrom, a hub piece through its parent; a lookup gives no feature for unknown slugs', () => {
  const records = new Map([
    ['p', { id: 'p', promptContext: { raisedFrom: 'feature-forge:one-model/FF-2' } }],
    ['h', { id: 'h', parentHub: 'p' }],
    ['r', { id: 'r', raisedFrom: 'feature-forge:no-grill/FF-1' }],
    ['x', { id: 'x', promptContext: { raisedFrom: 'claude-code-session' } }],
    ['gone', { id: 'gone', promptContext: { raisedFrom: 'feature-forge:deleted-feature/FF-1' } }],
  ]);
  assert.strictEqual(featureSlugOf(records.get('h'), records), 'one-model');
  assert.strictEqual(featureSlugOf(records.get('r'), records), 'no-grill');
  assert.strictEqual(featureSlugOf(records.get('x'), records), null);
  const modelOf = grillModelLookup(records, features(tmp()));
  assert.deepStrictEqual(['p', 'h', 'r', 'x', 'gone'].map(modelOf), ['local/ornith:35b', 'local/ornith:35b', NONE, NO_FEATURE, NO_FEATURE]);
});

function world() {
  const root = tmp();
  const featuresDir = features(root);
  const a = path.join(root, 'a');
  write(path.join(root, 'projects.json'), [{ label: 'a', repoRoot: a, pipelineDir: a }]);
  const q = (...rest) => path.join(a, 'queue', ...rest);
  const rf = (slug, item) => ({ raisedFrom: `feature-forge:${slug}/${item}` });
  const h = (stage, iso, detail) => ({ stage, at: new Date(Date.parse(iso)).toISOString(), ...(detail ? { detail } : {}) });
  const MISSING = 'plan cites missing-file target(s): src/x.ts';
  // one-model feature: clean, failed-then-passed, carried by hand, carried by Sonnet, carried by Opus (also by hand: the ledger wins), not yet built
  write(q('done', 'clean.json'), { id: 'clean', promptContext: rf('one-model', 'FF-1'), mergedAt: '2026-12-03T10:00:00Z', history: [h('pending', '2026-12-03T09:00:00Z'), h('merged', '2026-12-03T10:00:00Z')] });
  write(q('done', 'fixed.json'), { id: 'fixed', promptContext: rf('one-model', 'FF-2'), mergedAt: '2026-12-03T12:00:00Z', history: [h('blocked', '2026-12-03T09:00:00Z', MISSING), h('merged', '2026-12-03T12:00:00Z')] });
  write(q('blocked', 'byhand.json'), { id: 'byhand', promptContext: rf('one-model', 'FF-3'), history: [h('blocked', '2026-12-03T09:00:00Z', 'Deterministic gate: ungrounded-field: X in adhoc')] });
  write(q('done', 'carry-byhand.json'), { id: 'carry-byhand', promptContext: { rawText: 'CARRIED BY HAND (operator). REPLACES byhand' }, history: [h('pending', '2026-12-03T13:00:00Z')] });
  write(q('blocked', 'son.json'), { id: 'son', promptContext: rf('one-model', 'FF-4'), history: [h('blocked', '2026-12-03T09:00:00Z', MISSING)] });
  write(q('blocked', 'op.json'), { id: 'op', promptContext: rf('one-model', 'FF-5'), history: [h('blocked', '2026-12-03T09:00:00Z', MISSING)] });
  write(q('done', 'carry-op.json'), { id: 'carry-op', promptContext: { rawText: 'CARRIED BY HAND (overseer). REPLACES op' }, history: [] });
  write(q('pending', 'waiting.json'), { id: 'waiting', promptContext: rf('one-model', 'FF-6'), history: [h('pending', '2026-12-03T09:00:00Z')] });
  // a hub parent (left out) and its piece (counted, through the parent's raisedFrom); the piece failed once then merged
  write(q('coordinating', 'hub.json'), { id: 'hub', promptContext: rf('two-models', 'FF-1'), history: [h('blocked', '2026-12-03T08:00:00Z', 'plan truncated'), h('coordinating', '2026-12-03T08:30:00Z')] });
  write(q('done', 'HUB1-01.json'), { id: 'HUB1-01', parentHub: 'hub', mergedAt: '2026-12-03T11:00:00Z', history: [h('blocked', '2026-12-03T09:00:00Z', 'plan truncated'), h('merged', '2026-12-03T11:00:00Z')] });
  // no Grill: one piece, not built; mixed: one piece, clean
  write(q('pending', 'nogrill.json'), { id: 'nogrill', promptContext: rf('no-grill', 'FF-1'), history: [h('blocked', '2026-12-03T09:00:00Z', MISSING)] });
  write(q('done', 'mix.json'), { id: 'mix', promptContext: rf('two-unsaved', 'FF-1'), mergedAt: '2026-12-02T10:00:00Z', history: [h('merged', '2026-12-02T10:00:00Z')] });
  // left out of the groups: not a Feature Forge piece; a piece with no history in the window
  write(q('blocked', 'plain.json'), { id: 'plain', history: [h('blocked', '2026-12-03T09:00:00Z', MISSING)] });
  write(q('done', 'old.json'), { id: 'old', promptContext: rf('one-model', 'FF-9'), mergedAt: '2026-11-01T10:00:00Z', history: [h('merged', '2026-11-01T10:00:00Z')] });
  const ledger = path.join(root, 'friction-ledger.jsonl');
  write(ledger, [
    { kind: 'carry', task: 'son', failureClasses: ['plan-missing-file'], carryModel: 'claude-sonnet-5-5', at: '2026-12-03T14:00:00Z' },
    { kind: 'carry', task: 'op', failureClasses: ['plan-missing-file'], carryModel: 'claude-opus-5-5', at: '2026-12-03T15:00:00Z' },
    { kind: 'carry', task: 'op', failureClasses: ['plan-missing-file'], carryModel: 'claude-sonnet-5-5', at: '2026-12-03T14:00:00Z' },   // an earlier Sonnet row after the Opus one: Opus still wins
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
  return { projectsPath: path.join(root, 'projects.json'), frictionLedgerPath: ledger, featuresDir };
}

test('readFailureReport: pieces grouped by Grill model with each outcome and the first-failure causes', async () => {
  const { grillModels } = await readFailureReport({ ...world(), days: 7, now: NOW });
  const by = Object.fromEntries(grillModels.map((g) => [g.model, g]));
  assert.deepStrictEqual(Object.keys(by).sort(), ['claude/unknown', 'local/ornith:35b', MIXED, NONE].sort());
  const one = by['local/ornith:35b'];
  assert.deepStrictEqual(
    [one.pieces, one.cleanFirstPass, one.failedThenPassed, one.carriedByHand, one.carriedBySonnet, one.carriedByOpus, one.notYetBuilt],
    [6, 1, 1, 1, 1, 1, 1],
  );
  assert.deepStrictEqual(one.taskIds, ['byhand', 'clean', 'fixed', 'op', 'son', 'waiting']);
  assert.deepStrictEqual(one.firstFailureCauses, { 'plan-missing-file': 3, 'ungrounded-field': 1 });
  const two = by['claude/unknown'];
  assert.deepStrictEqual([two.pieces, two.failedThenPassed, two.taskIds], [1, 1, ['HUB1-01']]);
  assert.deepStrictEqual(two.firstFailureCauses, { 'plan-truncated': 1 });
  assert.deepStrictEqual([by[NONE].pieces, by[NONE].notYetBuilt], [1, 1]);
  assert.deepStrictEqual([by[MIXED].pieces, by[MIXED].cleanFirstPass], [1, 1]);
  assert.strictEqual(grillModels[0].model, 'local/ornith:35b');   // most pieces first
});

test('readFailureReport: each cause row counts its tasks per Grill model; tasks outside Feature Forge are "no feature"', async () => {
  const { rows } = await readFailureReport({ ...world(), days: 7, now: NOW });
  const missing = rows.find((r) => r.cause === 'plan-missing-file');
  assert.deepStrictEqual(missing.grillModels, { 'local/ornith:35b': 3, none: 1, [NO_FEATURE]: 1 });
  const truncated = rows.find((r) => r.cause === 'plan-truncated');
  assert.deepStrictEqual(truncated.grillModels, { 'claude/unknown': 2 });   // the hub parent and its piece
});
