'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { report, summarize, resultReader, parseDays, toText, NO_LANE } = require('./token-efficiency.js');

const NOW = Date.parse('2026-12-01T12:00:00.000Z');

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-eff-'));
  const q = path.join(dir, 'queue');
  for (const f of ['done', 'done/_archived_no_action', 'done/_superseded', 'pending', 'blocked', 'worklogs']) fs.mkdirSync(path.join(q, f), { recursive: true });
  const put = (folder, id, body) => fs.writeFileSync(path.join(q, folder, `${id}.json`), JSON.stringify({ id, ...body }));
  put('done', 't-merged', { mergedAt: '2026-11-30T10:00:00Z' });
  put('done', 't-done-not-merged', {});
  put('done/_archived_no_action', 't-archived', {});
  put('done/_superseded', 't-superseded', {});
  put('pending', 't-open', {});
  put('worklogs', 't-only-worklog', {});
  fs.writeFileSync(path.join(q, 'done', 't-broken.json'), '{not json');
  const dbPath = path.join(dir, 'model-stats.db');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE model_calls (call_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, stage TEXT, model TEXT, started_at TEXT NOT NULL, prompt_eval_count INTEGER, eval_count INTEGER, instance_id TEXT)');
  const ins = db.prepare('INSERT INTO model_calls VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  let n = 0;
  const call = (task, lane, at, input, output) => ins.run(`c${n += 1}`, task, 'implement', 'm', at, input, output, lane);
  call('t-merged', 'worker-3090', '2026-11-30T09:00:00.000Z', 1000, 10);
  call('t-merged', 'worker-3090', '2026-11-30T09:10:00.000Z', 500, 5);
  call('t-merged', 'worker-cloud2', '2026-11-30T09:20:00.000Z', 300, 3);        // drafted by two lanes: counted on each
  call('t-archived', 'worker-cloud2', '2026-11-30T11:00:00.000Z', 2000, 20);
  call('t-superseded', 'worker-cloud2', '2026-12-01T01:00:00.000Z', 100, 1);
  call('t-done-not-merged', 'worker-cloud2', '2026-12-01T01:05:00.000Z', 50, 1);
  call('t-open', 'worker-3090', '2026-12-01T02:00:00.000Z', 700, 7);
  call('t-only-worklog', 'worker-3090', '2026-12-01T02:10:00.000Z', 40, 4);     // a worklog is not a record: unknown
  call('t-broken', 'worker-3090', '2026-12-01T02:20:00.000Z', 30, 3);           // unreadable done record: not merged
  call('t-merged', null, '2026-12-01T03:00:00.000Z', 9, null);                   // no lane, no output count
  call('t-merged', 'worker-3090', '2026-11-01T00:00:00.000Z', 99999, 9);         // outside the period
  db.close();
  return { dir, q, dbPath };
}

test('the final result of a task comes from the queue folders', () => {
  const { q } = fixture();
  const resultOf = resultReader(q);
  assert.deepEqual(['t-merged', 't-done-not-merged', 't-archived', 't-superseded', 't-open', 't-only-worklog', 't-broken', 't-nowhere'].map(resultOf),
    ['merged', 'not-merged', 'not-merged', 'not-merged', 'open', 'unknown', 'not-merged', 'unknown']);
  assert.equal(resultReader(path.join(q, 'missing'))('x'), 'unknown');
});

test('the report: per lane and per day, a task on two lanes counted on each, tokens split by final result, input per merged task', () => {
  const { q, dbPath } = fixture();
  const before = fs.statSync(dbPath).mtimeMs;
  const r = report({ dbPath, queueDir: q, days: 7, now: NOW });
  assert.equal(r.ok, true);
  assert.equal(r.days, 7);
  assert.deepEqual(Object.keys(r.byLane).sort(), [NO_LANE, 'worker-3090', 'worker-cloud2']);
  assert.deepEqual(r.byLane['worker-3090'], { calls: 5, inputTokens: 2270, outputTokens: 29, tasks: 4, tasksMerged: 1, inputMerged: 1500, inputNotMerged: 30, inputOpen: 700, inputUnknown: 40, inputPerMergedTask: 2270 });
  assert.deepEqual(r.byLane['worker-cloud2'], { calls: 4, inputTokens: 2450, outputTokens: 25, tasks: 4, tasksMerged: 1, inputMerged: 300, inputNotMerged: 2150, inputOpen: 0, inputUnknown: 0, inputPerMergedTask: 2450 });
  assert.deepEqual([r.byLane[NO_LANE].calls, r.byLane[NO_LANE].inputTokens, r.byLane[NO_LANE].outputTokens], [1, 9, 0]);
  assert.deepEqual(Object.keys(r.byDay).sort(), ['2026-11-30', '2026-12-01']);
  assert.deepEqual([r.byDay['2026-11-30']['worker-3090'].inputTokens, r.byDay['2026-11-30']['worker-3090'].tasksMerged, r.byDay['2026-11-30']['worker-3090'].inputPerMergedTask], [1500, 1, 1500]);
  assert.deepEqual([r.byDay['2026-12-01']['worker-3090'].inputTokens, r.byDay['2026-12-01']['worker-3090'].tasksMerged, r.byDay['2026-12-01']['worker-3090'].inputPerMergedTask], [770, 0, null]);
  assert.equal(fs.statSync(dbPath).mtimeMs, before, 'the database is not written');
  assert.equal(report({ dbPath, queueDir: q, days: 60, now: NOW }).byLane['worker-3090'].inputTokens, 2270 + 99999, 'a longer period includes the older call');
});

test('summarize is pure and counts a task once per row', () => {
  const calls = [{ taskId: 'a', lane: 'L', day: 'D', input: 5, output: 1 }, { taskId: 'a', lane: 'L', day: 'D', input: 7, output: 1 }];
  const s = summarize(calls, () => 'merged');
  assert.deepEqual([s.byLane.L.tasks, s.byLane.L.tasksMerged, s.byLane.L.inputPerMergedTask, s.byDay.D.L.tasks], [1, 1, 12, 1]);
  assert.deepEqual(summarize([], () => 'open'), { byLane: {}, byDay: {} });
});

test('days: default 7, junk falls back, capped at 365', () => {
  assert.deepEqual([undefined, 'x', '0', '-3', '2', '2.9', '9999'].map(parseDays), [7, 7, 7, 7, 2, 2, 365]);
});

test('the command line: --json prints one JSON object, plain prints a table, a missing database is an error object and exit 1', () => {
  const { dir, dbPath } = fixture();
  const cli = path.join(__dirname, 'token-efficiency.js');
  const env = { ...process.env, AGENT_MANAGER_PIPELINE_DIR: dir, AGENT_MANAGER_MODEL_STATS_DB_PATH: dbPath };
  const j = spawnSync(process.execPath, ['--no-warnings', cli, '--days', '3650', '--json'], { env, encoding: 'utf8' });
  assert.equal(j.status, 0);
  const parsed = JSON.parse(j.stdout);
  assert.deepEqual([parsed.ok, parsed.days, parsed.byLane['worker-cloud2'].inputTokens], [true, 365, 2450]);
  const t = spawnSync(process.execPath, ['--no-warnings', cli, '--days', '3650'], { env, encoding: 'utf8' });
  assert.match(t.stdout, /worker-cloud2 \| 4 \| 2,450 \| 25 \| 4 \| 1 \| 2,450 \| 2,150 \| 0/);
  assert.match(toText(parsed), /lane \| calls \| input/);
  const bad = spawnSync(process.execPath, ['--no-warnings', cli, '--json'], { env: { ...env, AGENT_MANAGER_MODEL_STATS_DB_PATH: path.join(dir, 'nope.db') }, encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.equal(JSON.parse(bad.stdout).ok, false);
});
