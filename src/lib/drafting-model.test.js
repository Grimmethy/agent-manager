'use strict';
require('../test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// src/lib/drafting-model.js and readDraftingReport (src/lib/failure-reader.js) on a temporary pipeline folder of real record files, a temporary friction ledger
// and a temporary model-stats.db with model_calls rows (Feature Forge 'A Failures tab', FF-5). Nothing here touches the real ~/.local/state or the real database.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { draftingLabel, median, readImplementCalls, groupByDraftingModel } = require('./drafting-model.js');
const { readDraftingReport } = require('./failure-reader.js');

const NOW = Date.parse('2026-12-12T18:00:00Z');
const write = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof o === 'string' ? o : JSON.stringify(o)); };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'drafting-model-'));
const h = (stage, iso, detail) => ({ stage, at: iso, ...(detail ? { detail } : {}) });

function makeDb(file, rows) {
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE model_calls (call_id TEXT PRIMARY KEY, task_id TEXT, stage TEXT, model TEXT, started_at TEXT, turns_used INTEGER)');
  const ins = db.prepare('INSERT INTO model_calls VALUES (?,?,?,?,?,?)');
  rows.forEach((r, i) => ins.run(`c${i}`, r[0], r[1], r[2], r[3], r[4]));
  db.close();
}

// Before 2026-12-10: two ornith pieces (one clean, one failed then passed); from 2026-12-10: Haiku pieces (clean x2, carried by hand, not built), a Sonnet carry run.
function world() {
  const root = tmp();
  const a = path.join(root, 'a');
  write(path.join(root, 'projects.json'), [{ label: 'a', repoRoot: a, pipelineDir: a }]);
  const q = (...rest) => path.join(a, 'queue', ...rest);
  write(q('done', 'o-clean.json'), { id: 'o-clean', mergedAt: '2026-12-08T10:00:00Z', history: [h('pending', '2026-12-08T09:00:00Z'), h('merged', '2026-12-08T10:00:00Z')] });
  write(q('done', 'o-fixed.json'), { id: 'o-fixed', mergedAt: '2026-12-09T12:00:00Z', history: [h('blocked', '2026-12-09T09:00:00Z', 'plan truncated'), h('merged', '2026-12-09T12:00:00Z')] });
  write(q('done', 'h-clean1.json'), { id: 'h-clean1', mergedAt: '2026-12-10T10:00:00Z', history: [h('merged', '2026-12-10T10:00:00Z')] });
  write(q('done', 'h-clean2.json'), { id: 'h-clean2', mergedAt: '2026-12-11T10:00:00Z', history: [h('merged', '2026-12-11T10:00:00Z')] });
  write(q('blocked', 'h-hand.json'), { id: 'h-hand', history: [h('blocked', '2026-12-11T09:00:00Z', 'plan truncated')] });
  write(q('done', 'carry-h-hand.json'), { id: 'carry-h-hand', promptContext: { rawText: 'CARRIED BY HAND (operator). REPLACES h-hand' }, history: [h('pending', '2026-12-11T13:00:00Z')] });
  write(q('done', 'h-esc.json'), { id: 'h-esc', mergedAt: '2026-12-11T12:00:00Z', history: [h('merged', '2026-12-11T12:00:00Z')] });
  write(q('pending', 'h-wait.json'), { id: 'h-wait', history: [h('pending', '2026-12-12T09:00:00Z')] });
  // a hub parent (left out) and its piece (counted); a task with no implement call (not drafted); a piece whose only history is before the window
  write(q('coordinating', 'hub.json'), { id: 'hub', history: [h('coordinating', '2026-12-11T08:30:00Z')] });
  write(q('done', 'hub-01.json'), { id: 'hub-01', parentHub: 'hub', mergedAt: '2026-12-11T11:00:00Z', history: [h('merged', '2026-12-11T11:00:00Z')] });
  write(q('pending', 'no-call.json'), { id: 'no-call', history: [h('pending', '2026-12-11T09:00:00Z')] });
  write(q('done', 'old.json'), { id: 'old', mergedAt: '2026-11-01T10:00:00Z', history: [h('merged', '2026-11-01T10:00:00Z')] });
  write(q('blocked', 'h-son.json'), { id: 'h-son', history: [h('blocked', '2026-12-11T09:00:00Z', 'plan truncated')] });
  write(q('blocked', 'h-op.json'), { id: 'h-op', history: [h('blocked', '2026-12-11T09:00:00Z', 'plan truncated')] });
  const ledger = path.join(root, 'friction-ledger.jsonl');
  write(ledger, [
    { kind: 'carry', task: 'h-son', carryModel: 'claude-sonnet-5-5', at: '2026-12-11T14:00:00Z' },
    { kind: 'carry', task: 'h-op', carryModel: 'claude-opus-5-5', at: '2026-12-11T15:00:00Z' },
    { kind: 'carry', task: 'h-op', carryModel: 'claude-sonnet-5-5', at: '2026-12-11T14:00:00Z' },   // an earlier Sonnet row after the Opus one: Opus still wins
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
  const dbPath = path.join(root, 'model-stats.db');
  makeDb(dbPath, [
    ['o-clean', 'implement', 'ornith:35b', '2026-12-08T09:10:00Z', 10],
    ['o-fixed', 'implement', 'ornith:35b', '2026-12-09T09:10:00Z', 30],
    ['o-fixed', 'implement', 'ornith-p40:35b', '2026-12-09T10:10:00Z', 20],   // a second run on another ornith lane: the first run decides the model
    ['h-clean1', 'implement', 'claude-haiku-5-5', '2026-12-10T09:10:00Z', 4],
    ['h-clean2', 'implement', 'claude-haiku-5-5', '2026-12-11T09:10:00Z', 8],
    ['h-clean2', 'orient', 'claude-haiku-5-5', '2026-12-11T09:00:00Z', 99],   // not an implement run: never counted
    ['h-hand', 'implement', 'claude-haiku-5-5', '2026-12-11T09:20:00Z', 12],
    ['h-esc', 'implement', 'claude-haiku-5-5', '2026-12-11T09:40:00Z', 3],
    ['h-esc', 'implement', 'claude-sonnet-5-5', '2026-12-11T11:40:00Z', 5],   // the later Sonnet run is a Sonnet run; the piece stays Haiku's
    ['h-wait', 'implement', 'claude-haiku-5-5', '2026-12-12T09:20:00Z', 16],
    ['hub-01', 'implement', 'claude-haiku-5-5', '2026-12-11T10:20:00Z', null],   // a run with no turns_used: counted as a piece, not as a turn sample
    ['h-op', 'implement', 'claude-haiku-5-5', '2026-12-11T09:35:00Z', 5],
    ['h-son', 'implement', 'claude-haiku-5-5', '2026-12-11T09:30:00Z', 6],
    ['carry-x', 'implement', 'claude-sonnet-5-5', '2026-12-11T15:00:00Z', 2],
    ['old', 'implement', 'claude-opus-5-5', '2026-11-01T09:00:00Z', 50],
    ['hub', 'implement', 'ornith:35b', '2026-12-11T08:00:00Z', 1],   // the hub parent: left out of the pieces
  ]);
  return { projectsPath: path.join(root, 'projects.json'), frictionLedgerPath: ledger, dbPath, root };
}

const by = (report) => Object.fromEntries(report.models.map((m) => [m.model, m]));

test('draftingLabel: Haiku / Sonnet / Opus lanes, ornith as local ornith, other local models by name, empty = unknown', () => {
  assert.deepStrictEqual(
    ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'ornith:35b', 'ornith-p40:35b', 'qwen3.8:27b-q4_K_M', ''].map(draftingLabel),
    ['Haiku', 'Sonnet', 'Opus', 'local ornith', 'local ornith', 'local qwen3.8', 'unknown'],
  );
});

test('median: odd count, even count (mean of the middle two), empty', () => {
  assert.strictEqual(median([5, 1, 9]), 5);
  assert.strictEqual(median([1, 2, 3, 10]), 2.5);
  assert.strictEqual(median([]), null);
});

test('readDraftingReport, from 2026-12-10: Haiku pieces, outcomes and the turns median and max per model', async () => {
  const w = world();
  const r = await readDraftingReport({ ...w, from: '2026-12-10', now: NOW });
  assert.strictEqual(r.turnsError, null);
  assert.strictEqual(r.turnsSource, 'model-stats.db');
  assert.deepStrictEqual([r.from, r.to], ['2026-12-10', '2026-12-12']);
  const m = by(r);
  assert.deepStrictEqual(Object.keys(m).sort(), ['Haiku', 'Sonnet', 'local ornith']);
  // the hub parent's own ornith run is a run (a turn sample) but not a piece
  assert.deepStrictEqual([m['local ornith'].pieces, m['local ornith'].runs, m['local ornith'].maxTurns], [0, 1, 1]);
  const hk = m.Haiku;
  // pieces: h-clean1, h-clean2, h-esc, h-hand, h-wait, hub-01, h-son (the hub parent, no-call and old are left out); h-clean1, h-clean2, h-esc and hub-01 are the 4 clean passes
  assert.deepStrictEqual(
    [hk.pieces, hk.cleanFirstPass, hk.failedThenPassed, hk.carriedByHand, hk.carriedBySonnet, hk.carriedByOpus, hk.notYetBuilt],
    [8, 4, 0, 1, 1, 1, 1],
  );
  assert.deepStrictEqual(hk.taskIds, ['h-clean1', 'h-clean2', 'h-esc', 'h-hand', 'h-op', 'h-son', 'h-wait', 'hub-01']);
  // turns: 4, 8, 3, 12, 16, 6 (the null run and the orient row are not samples): plus h-op's 5: sorted 3 4 5 6 8 12 16, median 6, max 16
  assert.deepStrictEqual([hk.runs, hk.medianTurns, hk.maxTurns], [7, 6, 16]);
  assert.deepStrictEqual([m.Sonnet.pieces, m.Sonnet.runs, m.Sonnet.medianTurns, m.Sonnet.maxTurns], [0, 2, 3.5, 5]);
  assert.strictEqual(r.models[0].model, 'Haiku');   // most pieces first
});

test('readDraftingReport, to 2026-12-09: the earlier window shows the ornith pieces and their turns', async () => {
  const w = world();
  const r = await readDraftingReport({ ...w, from: '2026-12-01', to: '2026-12-09', now: NOW });
  assert.strictEqual(r.to, '2026-12-09');
  const m = by(r);
  assert.deepStrictEqual(Object.keys(m), ['local ornith']);
  const o = m['local ornith'];
  assert.deepStrictEqual([o.pieces, o.cleanFirstPass, o.failedThenPassed, o.notYetBuilt], [2, 1, 1, 0]);
  // runs that started in the window: 10, 30 (ornith:35b) and 20 (ornith-p40:35b): median 20, max 30
  assert.deepStrictEqual([o.runs, o.medianTurns, o.maxTurns], [3, 20, 30]);
});

test('readDraftingReport: the default window is the last 7 days; a piece outside the window and its runs are not counted', async () => {
  const w = world();
  const r = await readDraftingReport({ ...w, days: 7, now: NOW });
  assert.strictEqual(r.from, '2026-12-05');
  assert.ok(!by(r).Opus, 'the November Opus run is outside the window');
  assert.strictEqual(by(r)['local ornith'].pieces, 2);
});

test('readDraftingReport: a missing model-stats.db gives turnsError (a reason, not blank), the pieces from implementTurns on the task, and does not throw', async () => {
  const w = world();
  const q = path.join(w.root, 'a', 'queue');
  write(path.join(q, 'done', 'o-clean.json'), { id: 'o-clean', mergedAt: '2026-12-11T10:00:00Z', implementTurns: { turnsUsed: 14, model: 'ornith:35b' }, history: [h('merged', '2026-12-11T10:00:00Z')] });
  write(path.join(q, 'done', 'h-clean1.json'), { id: 'h-clean1', mergedAt: '2026-12-11T10:00:00Z', implementTurns: { turnsUsed: 4, model: 'claude-haiku-5-5' }, history: [h('merged', '2026-12-11T10:00:00Z')] });
  write(path.join(q, 'done', 'h-clean2.json'), { id: 'h-clean2', mergedAt: '2026-12-11T10:00:00Z', implementTurns: { turnsUsed: 10, model: 'claude-haiku-5-5' }, history: [h('merged', '2026-12-11T10:00:00Z')] });
  const missing = path.join(w.root, 'nope', 'model-stats.db');
  const r = await readDraftingReport({ ...w, dbPath: missing, from: '2026-12-10', now: NOW });
  assert.match(r.turnsError, /model-stats\.db not found at .*nope/);
  assert.strictEqual(r.turnsSource, 'task records');
  const m = by(r);
  assert.deepStrictEqual([m.Haiku.pieces, m.Haiku.cleanFirstPass, m.Haiku.runs, m.Haiku.medianTurns, m.Haiku.maxTurns], [2, 2, 2, 7, 10]);
  assert.deepStrictEqual([m['local ornith'].pieces, m['local ornith'].maxTurns], [1, 14]);
});

test('readDraftingReport: an unreadable model-stats.db (not a database) and one with no model_calls table both give a reason and the task-record fallback', async () => {
  const w = world();
  const junk = path.join(w.root, 'junk.db');
  fs.writeFileSync(junk, 'this is not a sqlite file at all, just text');
  const r1 = await readDraftingReport({ ...w, dbPath: junk, from: '2026-12-10', now: NOW });
  assert.match(r1.turnsError, /could not be read/);
  assert.strictEqual(r1.turnsSource, 'task records');
  const empty = path.join(w.root, 'empty.db');
  new DatabaseSync(empty).close();
  const r2 = await readDraftingReport({ ...w, dbPath: empty, from: '2026-12-10', now: NOW });
  assert.match(r2.turnsError, /could not be read.*model_calls/);
});

test('readDraftingReport: an invalid or reversed date throws a message naming it', async () => {
  const w = world();
  await assert.rejects(readDraftingReport({ ...w, from: '2026-13-40', now: NOW }), /invalid from date '2026-13-40'/);
  await assert.rejects(readDraftingReport({ ...w, to: 'yesterday', now: NOW }), /invalid to date 'yesterday'/);
  await assert.rejects(readDraftingReport({ ...w, from: '2026-12-11', to: '2026-12-10', now: NOW }), /is after to/);
});

test('readImplementCalls never throws and reads only the implement stage', () => {
  const w = world();
  const ok = readImplementCalls(w.dbPath);
  assert.strictEqual(ok.ok, true);
  assert.ok(ok.calls.every((c) => c.taskId && c.model));
  assert.ok(!ok.calls.some((c) => c.turnsUsed === 99), 'the orient row is not read');
  assert.strictEqual(readImplementCalls('').ok, false);
});

test('groupByDraftingModel: a task with no implement call is not a drafted piece', () => {
  const records = new Map([['x', { id: 'x', history: [h('pending', '2026-12-11T09:00:00Z')] }]]);
  const g = groupByDraftingModel({ records, db: { ok: true, calls: [] }, since: 0, until: NOW, failStages: new Set(), isCarriedByHand: () => false, ledgerModel: () => null });
  assert.deepStrictEqual(g.models, []);
});
