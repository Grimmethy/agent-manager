'use strict';

// Tokens per merged task: a READ-ONLY report (feature cloud-lane-token-efficiency, FF-3; owner 2026-11-30: token use must come down, first it must be
// measurable). It sums model-stats.db model_calls by task and joins each task's FINAL RESULT read from the queue folders, because the table itself never
// records 'merged' (an outcome is written only on one call per task).
//
//   node src/token-efficiency.js [--days 7] [--json]
//
// Final result of a task id: a record in queue/done/<id>.json with mergedAt = merged; a record in queue/done/_archived*, queue/done/_superseded or in
// queue/done without mergedAt = not merged; a record in any other queue folder = open; no record anywhere = unknown.
// A task drafted by several lanes is counted on the lane of each call. A call with no instance_id is reported under '(no lane)'.
// inputPerMergedTask = ALL input tokens of the lane in the period / the lane's merged tasks (so waste raises it); null when nothing merged.
// The database is opened read-only; nothing is written anywhere; no timer: it runs when asked.
//
// KNOWN GAP (measured 2026-11-30): rows are missing from model_calls for some call paths (76 rows for worker-cloud2 against 291 calls on its gateway meter),
// so cloud totals here are a LOWER bound until those paths record their calls. That hunt is a separate task.

const fs = require('node:fs');
const path = require('node:path');

const NO_LANE = '(no lane)';
const OPEN_FOLDERS_SKIP = new Set(['worklogs', 'node-packages', 'done']);

function dbPathFrom(env) {
  return env.AGENT_MANAGER_MODEL_STATS_DB_PATH || path.join(env.AGENT_MANAGER_PIPELINE_DIR || env.AGENT_MANAGER_REPO_ROOT || path.join(__dirname, '..'), 'model-stats.db');
}

function queueDirFrom(env) {
  return path.join(env.AGENT_MANAGER_PIPELINE_DIR || env.AGENT_MANAGER_REPO_ROOT || path.join(__dirname, '..'), 'queue');
}

// -> rows [{ taskId, lane, day, input, output }] for calls started at or after sinceIso. Read-only.
function readCalls(dbPath, sinceIso) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare('SELECT task_id AS taskId, instance_id AS lane, started_at AS startedAt, prompt_eval_count AS input, eval_count AS output FROM model_calls WHERE started_at >= ?')
      .all(sinceIso)
      .map((r) => ({ taskId: String(r.taskId), lane: r.lane || NO_LANE, day: String(r.startedAt).slice(0, 10), input: Number(r.input) || 0, output: Number(r.output) || 0 }));
  } finally { db.close(); }
}

// -> (taskId) => 'merged' | 'not-merged' | 'open' | 'unknown'. Folder listings are read once; a done record is opened only when asked about.
function resultReader(queueDir) {
  const names = (dir) => { try { return new Set(fs.readdirSync(dir)); } catch (_) { return new Set(); } };
  const done = names(path.join(queueDir, 'done'));
  const closed = [];
  const open = [];
  let folders = [];
  try { folders = fs.readdirSync(queueDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch (_) { /* no queue */ }
  for (const f of folders) if (!OPEN_FOLDERS_SKIP.has(f)) open.push(names(path.join(queueDir, f)));
  for (const f of done) if (f.startsWith('_')) closed.push(names(path.join(queueDir, 'done', f)));
  const cache = new Map();
  return (taskId) => {
    if (cache.has(taskId)) return cache.get(taskId);
    const file = `${taskId}.json`;
    let result = 'unknown';
    if (done.has(file)) {
      result = 'not-merged';
      try { if (JSON.parse(fs.readFileSync(path.join(queueDir, 'done', file), 'utf8')).mergedAt) result = 'merged'; } catch (_) { /* unreadable = not merged */ }
    } else if (open.some((s) => s.has(file))) result = 'open';
    else if (closed.some((s) => s.has(file))) result = 'not-merged';
    cache.set(taskId, result);
    return result;
  };
}

const INPUT_KEY = { merged: 'inputMerged', 'not-merged': 'inputNotMerged', open: 'inputOpen', unknown: 'inputUnknown' };
const emptyRow = () => ({ calls: 0, inputTokens: 0, outputTokens: 0, tasks: 0, tasksMerged: 0, inputMerged: 0, inputNotMerged: 0, inputOpen: 0, inputUnknown: 0, inputPerMergedTask: null });

// Pure: calls + a result function -> { byLane: {lane: row}, byDay: {day: {lane: row}} }.
function summarize(calls, resultOf) {
  const lanes = {};
  const days = {};
  const seen = new Map();   // row object -> Set of task ids already counted on it
  const add = (row, c, result) => {
    row.calls += 1;
    row.inputTokens += c.input;
    row.outputTokens += c.output;
    row[INPUT_KEY[result]] += c.input;
    if (!seen.has(row)) seen.set(row, new Set());
    const tasks = seen.get(row);
    if (!tasks.has(c.taskId)) { tasks.add(c.taskId); row.tasks += 1; if (result === 'merged') row.tasksMerged += 1; }
  };
  for (const c of calls) {
    const result = resultOf(c.taskId);
    add((lanes[c.lane] = lanes[c.lane] || emptyRow()), c, result);
    days[c.day] = days[c.day] || {};
    add((days[c.day][c.lane] = days[c.day][c.lane] || emptyRow()), c, result);
  }
  const finish = (row) => { row.inputPerMergedTask = row.tasksMerged > 0 ? Math.round(row.inputTokens / row.tasksMerged) : null; };
  Object.values(lanes).forEach(finish);
  Object.values(days).forEach((d) => Object.values(d).forEach(finish));
  return { byLane: lanes, byDay: days };
}

function parseDays(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n) || 1, 365) : 7;
}

function report({ dbPath, queueDir, days, now }) {
  const d = parseDays(days);
  const since = new Date((now || Date.now()) - d * 86400000).toISOString();
  const summary = summarize(readCalls(dbPath, since), resultReader(queueDir));
  return { ok: true, days: d, since, ...summary, note: 'rows are missing from model_calls for some call paths, so totals are a lower bound' };
}

function fmt(n) { return n === null || n === undefined ? '-' : Number(n).toLocaleString('en-US'); }

function toText(r) {
  const head = ['lane', 'calls', 'input', 'output', 'tasks', 'merged', 'input/merged task', 'input not merged', 'input open'];
  const line = (name, x) => [name, fmt(x.calls), fmt(x.inputTokens), fmt(x.outputTokens), fmt(x.tasks), fmt(x.tasksMerged), fmt(x.inputPerMergedTask), fmt(x.inputNotMerged + x.inputUnknown), fmt(x.inputOpen)].join(' | ');
  const out = [`Tokens per merged task, last ${r.days} day(s) (since ${r.since}). ${r.note}.`, '', head.join(' | ')];
  for (const lane of Object.keys(r.byLane).sort()) out.push(line(lane, r.byLane[lane]));
  for (const day of Object.keys(r.byDay).sort()) {
    out.push('', day);
    for (const lane of Object.keys(r.byDay[day]).sort()) out.push(line(lane, r.byDay[day][lane]));
  }
  return out.join('\n');
}

function main(argv, env) {
  const i = argv.indexOf('--days');
  try {
    const r = report({ dbPath: dbPathFrom(env), queueDir: queueDirFrom(env), days: i >= 0 ? argv[i + 1] : 7 });
    process.stdout.write((argv.includes('--json') ? JSON.stringify(r) : toText(r)) + '\n');
    return 0;
  } catch (err) {
    const error = `token-efficiency: ${String(err && err.message ? err.message : err).slice(0, 300)}`;
    process.stdout.write((argv.includes('--json') ? JSON.stringify({ ok: false, error }) : error) + '\n');
    return 1;
  }
}

if (require.main === module) process.exit(main(process.argv.slice(2), process.env));

module.exports = { report, summarize, resultReader, readCalls, parseDays, toText, dbPathFrom, queueDirFrom, NO_LANE };
