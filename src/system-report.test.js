'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// system-report.js now calls ensureRegistered() at load (classifyTask reads each source's
// reportClass off the registry) -- that path requires AGENT_MANAGER_REPO_ROOT the same as
// every other CLI entry point, and the real registerTaskSource() calls in task-sources.js
// have to have run for classifyTask's assertions to mean anything. Matches review-task.test.js.
process.env.AGENT_MANAGER_REPO_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'system-report-root-'));
process.env.AGENT_MANAGER_PIPELINE_DIR = process.env.AGENT_MANAGER_REPO_ROOT;
require('./task-sources.js');

const {
  classifyTask, scanTaskActivity, computeDowntime, computeTimeAccounting,
  computeQueueHealth, computeSelfAuditActivity, computeBlockedPatterns, buildPlainEnglishSummary, fmtLocal,
  renderMarkdown, generateReport, checkDue, loadSchedule,
} = require('./system-report.js');
const { appendSample } = require('./uptime-log.js');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'system-report-test-'));
}

function writeTask(dir, id, task) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, ...task }));
}

test('classifyTask: blocked/archived tasks are always junk regardless of source', () => {
  assert.equal(classifyTask({ source: 'manual' }, 'blocked'), 'junk');
  assert.equal(classifyTask({ source: 'backlog_fulfillment' }, 'archived'), 'junk');
});

test('classifyTask: core built-ins report the bucket their registration declares', () => {
  // adhoc (manual resolves to it) -> benefit; deep_dive -> benefit;
  // brain_dump_sort / path_prefetch_resolve -> housekeeping. All set in task-sources.js.
  assert.equal(classifyTask({ source: 'manual', domain: 'adhoc' }, 'done'), 'benefit');
  assert.equal(classifyTask({ source: 'deep_dive' }, 'done'), 'benefit');
  assert.equal(classifyTask({ source: 'brain_dump_sort' }, 'done'), 'housekeeping');
  assert.equal(classifyTask({ source: 'path_prefetch_resolve' }, 'done'), 'housekeeping');
});

test('classifyTask: a source with no reportClass (or an unloaded plugin source) is "unclear"', () => {
  // arch_discovery / observability_review live in agent-manager-hygiene, not loaded here.
  assert.equal(classifyTask({ source: 'arch_discovery' }, 'done'), 'unclear');
  assert.equal(classifyTask({ source: 'observability_review', implementResponse: 'genuine issue' }, 'done'), 'unclear');
});

// ADR-0022 Stage A3/G: classifyTask reads reportClass off the registry only -- no hardcoded
// source->bucket mapping. Guard the seam so a future refactor can't silently drop it.
test('classifyTask: reads reportClass off the registry -- string and (task) => bucket forms', () => {
  const { registerTaskSource, getRegisteredSource } = require('./task-source-registry.js');
  if (!getRegisteredSource('sg_probe_static')) {
    registerTaskSource('sg_probe_static', { priority: 50, next: () => null, reportClass: 'filtering' });
  }
  if (!getRegisteredSource('sg_probe_dynamic')) {
    registerTaskSource('sg_probe_dynamic', {
      priority: 50, next: () => null,
      reportClass: (t) => (t.implementResponse === 'good' ? 'benefit' : 'unclear'),
    });
  }
  assert.equal(classifyTask({ source: 'sg_probe_static' }, 'done'), 'filtering');
  assert.equal(classifyTask({ source: 'sg_probe_dynamic', implementResponse: 'good' }, 'done'), 'benefit');
  assert.equal(classifyTask({ source: 'sg_probe_dynamic', implementResponse: 'meh' }, 'done'), 'unclear');
  assert.equal(classifyTask({ source: 'sg_probe_static' }, 'blocked'), 'junk'); // blocked short-circuit wins
});

test('scanTaskActivity: only includes tasks whose terminal history timestamp falls in the window', () => {
  const dir = tempDir();
  const queueDir = path.join(dir, 'queue');
  writeTask(path.join(queueDir, 'done'), 'in-window', { source: 'manual', history: [{ at: '2026-08-19T10:30:00.000Z' }] });
  writeTask(path.join(queueDir, 'done'), 'before-window', { source: 'manual', history: [{ at: '2026-08-19T08:00:00.000Z' }] });
  writeTask(path.join(queueDir, 'blocked'), 'blocked-in-window', { source: 'observability_review', history: [{ at: '2026-08-19T10:45:00.000Z' }] });
  writeTask(path.join(queueDir, 'done', '_archived_no_action'), 'archived-in-window', { source: 'performance_review', createdAt: '2026-08-19T10:15:00.000Z' });

  const tasks = scanTaskActivity(dir, '2026-08-19T10:00:00.000Z', '2026-08-19T11:00:00.000Z');
  const ids = tasks.map((t) => t.id).sort();
  assert.deepEqual(ids, ['archived-in-window', 'blocked-in-window', 'in-window']);
  assert.equal(tasks.find((t) => t.id === 'blocked-in-window').classification, 'junk');
  assert.equal(tasks.find((t) => t.id === 'archived-in-window').classification, 'junk');
  assert.equal(tasks.find((t) => t.id === 'in-window').classification, 'benefit');
});

test('scanTaskActivity: malformed task JSON is skipped, not fatal', () => {
  const dir = tempDir();
  const doneDir = path.join(dir, 'queue', 'done');
  fs.mkdirSync(doneDir, { recursive: true });
  fs.writeFileSync(path.join(doneDir, 'bad.json'), '{not valid json');
  assert.doesNotThrow(() => scanTaskActivity(dir, '2026-08-19T00:00:00.000Z', '2026-08-20T00:00:00.000Z'));
});

test('scanTaskActivity: a record file dated before the window is not opened', () => {
  const dir = tempDir();
  const doneDir = path.join(dir, 'queue', 'done');
  writeTask(doneDir, 'old-file', { source: 'manual', history: [{ at: '2026-08-19T10:30:00.000Z' }] });
  const twoDaysBefore = new Date('2026-08-17T10:00:00.000Z');
  fs.utimesSync(path.join(doneDir, 'old-file.json'), twoDaysBefore, twoDaysBefore);
  const realRead = fs.readFileSync;
  const reads = [];
  fs.readFileSync = function (p, ...rest) {
    if (String(p).endsWith('old-file.json')) reads.push(p);
    return realRead.call(fs, p, ...rest);
  };
  const stats = {};
  let tasks;
  try {
    tasks = scanTaskActivity(dir, '2026-08-19T10:00:00.000Z', '2026-08-19T11:00:00.000Z', stats);
  } finally {
    fs.readFileSync = realRead;
  }
  assert.equal(reads.length, 0);
  assert.deepEqual(tasks.map((t) => t.id), []);
  assert.deepEqual(stats.skippedFiles, ['old-file.json']);
  assert.equal(stats.skippedByFileDate, 1);
});

test('scanTaskActivity: a record file dated inside or just before the window is opened and judged on its last event', () => {
  const dir = tempDir();
  const doneDir = path.join(dir, 'queue', 'done');
  writeTask(doneDir, 'inside', { source: 'manual', history: [{ at: '2026-08-19T10:30:00.000Z' }] });
  fs.utimesSync(path.join(doneDir, 'inside.json'), new Date('2026-08-19T10:45:00.000Z'), new Date('2026-08-19T10:45:00.000Z'));
  writeTask(doneDir, 'slack', { source: 'manual', history: [{ at: '2026-08-19T10:20:00.000Z' }] });
  fs.utimesSync(path.join(doneDir, 'slack.json'), new Date('2026-08-19T09:59:30.000Z'), new Date('2026-08-19T09:59:30.000Z'));
  const stats = {};
  const tasks = scanTaskActivity(dir, '2026-08-19T10:00:00.000Z', '2026-08-19T11:00:00.000Z', stats);
  assert.deepEqual(tasks.map((t) => t.id).sort(), ['inside', 'slack']);
  assert.deepEqual(stats.skippedFiles, []);
});

test('scanTaskActivity: a failed stat still opens the record and judges it on its last event', () => {
  const dir = tempDir();
  const doneDir = path.join(dir, 'queue', 'done');
  writeTask(doneDir, 'stat-fail', { source: 'manual', history: [{ at: '2026-08-19T10:30:00.000Z' }] });
  const realStat = fs.statSync;
  fs.statSync = function (p, ...rest) {
    if (String(p).endsWith('stat-fail.json')) throw new Error('EACCES: simulated stat failure');
    return realStat.call(fs, p, ...rest);
  };
  let tasks;
  try {
    tasks = scanTaskActivity(dir, '2026-08-19T10:00:00.000Z', '2026-08-19T11:00:00.000Z');
  } finally {
    fs.statSync = realStat;
  }
  assert.deepEqual(tasks.map((t) => t.id), ['stat-fail']);
});

test('computeDowntime: a gap wider than the threshold is reported as pipeline-down', () => {
  const dir = tempDir();
  appendSample(dir, new Date('2026-08-19T10:00:00.000Z'));
  appendSample(dir, new Date('2026-08-19T10:30:00.000Z')); // 30 min gap, well over threshold
  appendSample(dir, new Date('2026-08-19T10:31:00.000Z')); // resumes normal cadence
  const result = computeDowntime(dir, '2026-08-19T10:00:00.000Z', '2026-08-19T10:35:00.000Z');
  assert.ok(result.pipelineDownSec > 0);
  assert.equal(result.pipelineDownIntervals.length, 1);
});

test('computeDowntime: normal tick cadence reports zero pipeline downtime', () => {
  const dir = tempDir();
  appendSample(dir, new Date('2026-08-19T10:00:00.000Z'));
  appendSample(dir, new Date('2026-08-19T10:01:00.000Z'));
  appendSample(dir, new Date('2026-08-19T10:02:00.000Z'));
  const result = computeDowntime(dir, '2026-08-19T10:00:00.000Z', '2026-08-19T10:03:00.000Z');
  assert.equal(result.pipelineDownSec, 0);
});

test('computeDowntime: no samples at all reports the whole window as down', () => {
  const dir = tempDir();
  const result = computeDowntime(dir, '2026-08-19T10:00:00.000Z', '2026-08-19T11:00:00.000Z');
  assert.equal(result.pipelineDownSec, 3600);
});

test('computeTimeAccounting: returns null when the db file does not exist', () => {
  const dir = tempDir();
  const result = computeTimeAccounting(path.join(dir, 'nope.db'), [], '2026-08-19T00:00:00.000Z', '2026-08-20T00:00:00.000Z');
  assert.equal(result, null);
});

test('computeTimeAccounting: sums latency_ms per classification bucket, unmatched calls go to in-progress', () => {
  const { DatabaseSync } = require('node:sqlite');
  const dir = tempDir();
  const dbPath = path.join(dir, 'model-stats.db');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE model_calls (call_id TEXT, task_id TEXT, started_at TEXT, latency_ms INTEGER)');
  db.prepare('INSERT INTO model_calls (call_id, task_id, started_at, latency_ms) VALUES (?, ?, ?, ?)').run('c1', 'task-a', '2026-08-19T10:10:00.000Z', 5000);
  db.prepare('INSERT INTO model_calls (call_id, task_id, started_at, latency_ms) VALUES (?, ?, ?, ?)').run('c2', 'task-unmatched', '2026-08-19T10:20:00.000Z', 3000);
  db.close();

  const tasks = [{ id: 'task-a', classification: 'benefit' }];
  const result = computeTimeAccounting(dbPath, tasks, '2026-08-19T10:00:00.000Z', '2026-08-19T11:00:00.000Z');
  assert.equal(result.bucketSec.benefit, 5);
  assert.equal(result.bucketSec['in-progress'], 3);
});

// Cost accounting, 2026-08-23 (Grimmethy: "We should track it in the hourly/daily/weekly
// logs") -- a db with NO cost_usd column at all (the exact schema the test right above
// this one already uses) must still work, not throw "no such column".
test('computeTimeAccounting: a db with no cost_usd column at all reports zero cost, not a crash', () => {
  const { DatabaseSync } = require('node:sqlite');
  const dir = tempDir();
  const dbPath = path.join(dir, 'model-stats.db');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE model_calls (call_id TEXT, task_id TEXT, started_at TEXT, latency_ms INTEGER)');
  db.prepare('INSERT INTO model_calls (call_id, task_id, started_at, latency_ms) VALUES (?, ?, ?, ?)').run('c1', 'task-a', '2026-08-19T10:10:00.000Z', 5000);
  db.close();

  const tasks = [{ id: 'task-a', source: 'trouble_log', classification: 'benefit' }];
  const result = computeTimeAccounting(dbPath, tasks, '2026-08-19T10:00:00.000Z', '2026-08-19T11:00:00.000Z');
  assert.equal(result.totalCostUsd, 0);
  assert.equal(result.callsWithCost, 0);
  assert.deepEqual(result.costBySource, []);
  assert.equal(result.totalHypotheticalCostUsd, 0);
  assert.equal(result.callsWithHypotheticalCost, 0);
  assert.deepEqual(result.hypotheticalCostBySource, []);
});

// 2026-08-23, Grimmethy: "I'd like estimates for if we had used the API. Even if we used
// the local models." -- hypothetical_cost_usd is populated for EVERY call (real Claude
// AND local), unlike cost_usd (real spend, null for a local call).
test('computeTimeAccounting: sums hypothetical_cost_usd for BOTH real Claude calls and local-model calls', () => {
  const { DatabaseSync } = require('node:sqlite');
  const dir = tempDir();
  const dbPath = path.join(dir, 'model-stats.db');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE model_calls (call_id TEXT, task_id TEXT, started_at TEXT, latency_ms INTEGER, cost_usd REAL, hypothetical_cost_usd REAL)');
  // A real Claude call: cost_usd and hypothetical_cost_usd are the same real number.
  db.prepare('INSERT INTO model_calls (call_id, task_id, started_at, latency_ms, cost_usd, hypothetical_cost_usd) VALUES (?, ?, ?, ?, ?, ?)').run('c1', 'task-a', '2026-08-19T10:10:00.000Z', 5000, 0.30, 0.30);
  // A local call: cost_usd is null (free), but hypothetical_cost_usd is a real token-based estimate.
  db.prepare('INSERT INTO model_calls (call_id, task_id, started_at, latency_ms, cost_usd, hypothetical_cost_usd) VALUES (?, ?, ?, ?, ?, ?)').run('c2', 'task-b', '2026-08-19T10:15:00.000Z', 2000, null, 0.02);
  db.close();

  const tasks = [
    { id: 'task-a', source: 'manual', classification: 'benefit' },
    { id: 'task-b', source: 'brain_dump_sort', classification: 'housekeeping' },
  ];
  const result = computeTimeAccounting(dbPath, tasks, '2026-08-19T10:00:00.000Z', '2026-08-19T11:00:00.000Z');
  assert.ok(Math.abs(result.totalCostUsd - 0.30) < 1e-9, 'real spend only counts the real Claude call');
  assert.ok(Math.abs(result.totalHypotheticalCostUsd - 0.32) < 1e-9, 'hypothetical covers both calls');
  assert.equal(result.callsWithHypotheticalCost, 2);
  assert.ok(Math.abs(result.bucketHypotheticalCostUsd.housekeeping - 0.02) < 1e-9, 'the all-local bucket still shows a real hypothetical estimate');
  const local = result.hypotheticalCostBySource.find((s) => s.source === 'brain_dump_sort');
  assert.ok(Math.abs(local.costUsd - 0.02) < 1e-9);
});

test('computeTimeAccounting: sums cost_usd per classification bucket AND per task source', () => {
  const { DatabaseSync } = require('node:sqlite');
  const dir = tempDir();
  const dbPath = path.join(dir, 'model-stats.db');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE model_calls (call_id TEXT, task_id TEXT, started_at TEXT, latency_ms INTEGER, cost_usd REAL)');
  db.prepare('INSERT INTO model_calls (call_id, task_id, started_at, latency_ms, cost_usd) VALUES (?, ?, ?, ?, ?)').run('c1', 'task-a', '2026-08-19T10:10:00.000Z', 5000, 0.30);
  db.prepare('INSERT INTO model_calls (call_id, task_id, started_at, latency_ms, cost_usd) VALUES (?, ?, ?, ?, ?)').run('c2', 'task-b', '2026-08-19T10:15:00.000Z', 2000, 0.10);
  // A local (Ornith) call in the same window -- null cost_usd, must not count toward totalCostUsd.
  db.prepare('INSERT INTO model_calls (call_id, task_id, started_at, latency_ms, cost_usd) VALUES (?, ?, ?, ?, ?)').run('c3', 'task-c', '2026-08-19T10:20:00.000Z', 1000, null);
  db.close();

  const tasks = [
    { id: 'task-a', source: 'manual', classification: 'benefit' },
    { id: 'task-b', source: 'manual', classification: 'benefit' },
    { id: 'task-c', source: 'brain_dump_sort', classification: 'housekeeping' },
  ];
  const result = computeTimeAccounting(dbPath, tasks, '2026-08-19T10:00:00.000Z', '2026-08-19T11:00:00.000Z');
  assert.ok(Math.abs(result.totalCostUsd - 0.40) < 1e-9);
  assert.equal(result.callsWithCost, 2);
  assert.ok(Math.abs(result.bucketCostUsd.benefit - 0.40) < 1e-9);
  assert.equal(result.bucketCostUsd.housekeeping, 0);
  assert.equal(result.costBySource.length, 1);
  assert.equal(result.costBySource[0].source, 'manual');
  assert.ok(Math.abs(result.costBySource[0].costUsd - 0.40) < 1e-9);
  assert.equal(result.costBySource[0].calls, 2);
});

test('renderMarkdown: includes all major sections', () => {
  const md = renderMarkdown({
    period: 'hourly',
    startIso: '2026-08-19T10:00:00.000Z',
    endIso: '2026-08-19T11:00:00.000Z',
    tasks: [{ id: 't1', source: 'manual', classification: 'benefit' }],
    downtime: { pipelineDownSec: 0, pipelineDownIntervals: [], perInstanceDownSec: {} },
    timeAccounting: null,
  });
  assert.match(md, /# Hourly Report/);
  assert.match(md, /## By Source/);
  assert.match(md, /## Junk vs\. Benefit \(by task count\)/);
  assert.match(md, /## Downtime/);
  assert.match(md, /## Methodology & Limitations/);
});

test('generateReport: writes a markdown file under secondBrainDir/Agent Manager Reports/<period>/', () => {
  const dir = tempDir();
  writeTask(path.join(dir, 'queue', 'done'), 'task-a', { source: 'manual', history: [{ at: '2026-08-19T10:30:00.000Z' }] });
  const secondBrainDir = tempDir();

  const result = generateReport({
    period: 'hourly', startIso: '2026-08-19T10:00:00.000Z', endIso: '2026-08-19T11:00:00.000Z',
    pipelineDir: dir, instancesDir: path.join(dir, 'instances'), dbPath: path.join(dir, 'model-stats.db'), secondBrainDir,
  });

  assert.ok(fs.existsSync(result.filePath));
  assert.match(result.filePath, /Agent Manager Reports[\\/]hourly[\\/]/);
  assert.equal(result.taskCount, 1);
});

test('checkDue: bootstraps schedule on first run without generating any report', () => {
  const dir = tempDir();
  const instancesDir = path.join(dir, 'instances');
  fs.mkdirSync(instancesDir, { recursive: true });
  const secondBrainDir = tempDir();

  const generated = checkDue({ pipelineDir: dir, instancesDir, dbPath: path.join(dir, 'model-stats.db'), secondBrainDir, now: new Date('2026-08-19T10:00:00.000Z') });
  assert.deepEqual(generated, []);
  const schedule = loadSchedule(instancesDir);
  assert.equal(schedule.hourly.lastGeneratedAt, '2026-08-19T10:00:00.000Z');
  assert.equal(schedule.daily.lastGeneratedAt, '2026-08-19T10:00:00.000Z');
  assert.equal(schedule.weekly.lastGeneratedAt, '2026-08-19T10:00:00.000Z');
});

test('checkDue: generates only the periods whose interval has elapsed since last run', () => {
  const dir = tempDir();
  const instancesDir = path.join(dir, 'instances');
  fs.mkdirSync(instancesDir, { recursive: true });
  const secondBrainDir = tempDir();

  checkDue({ pipelineDir: dir, instancesDir, dbPath: path.join(dir, 'model-stats.db'), secondBrainDir, now: new Date('2026-08-19T10:00:00.000Z') });

  const oneHourLater = new Date('2026-08-19T11:05:00.000Z');
  const generated = checkDue({ pipelineDir: dir, instancesDir, dbPath: path.join(dir, 'model-stats.db'), secondBrainDir, now: oneHourLater });

  assert.equal(generated.length, 1);
  assert.equal(generated[0].period, 'hourly');
  const schedule = loadSchedule(instancesDir);
  assert.equal(schedule.hourly.lastGeneratedAt, oneHourLater.toISOString());
  assert.equal(schedule.daily.lastGeneratedAt, '2026-08-19T10:00:00.000Z'); // untouched
});

// Queue Health / Self-Audit Activity / Failure Patterns (2026-08-20, Grimmethy: "We need
// to build this sort of analysis into the daily report" -- after a manual investigation
// found a multi-day review-runner stall the report's own task-count numbers had no way to
// show, since nothing had reached a terminal state to be counted).

test('computeQueueHealth counts every live queue state, including nested drafting/<instance>/', () => {
  const dir = tempDir();
  writeTask(path.join(dir, 'queue', 'pending'), 'p1', {});
  writeTask(path.join(dir, 'queue', 'review'), 'r1', {});
  writeTask(path.join(dir, 'queue', 'review'), 'r2', {});
  writeTask(path.join(dir, 'queue', 'drafting', 'worker-1'), 'd1', {});
  writeTask(path.join(dir, 'queue', 'blocked'), 'b1', {});

  const health = computeQueueHealth(dir, new Date('2026-08-20T12:00:00.000Z'));
  assert.equal(health.counts.pending, 1);
  assert.equal(health.counts.review, 2);
  assert.equal(health.counts.drafting, 1);
  assert.equal(health.counts.blocked, 1);
  assert.equal(health.counts.approved, 0);
});

test('computeQueueHealth reports the oldest review/pending item age in seconds', () => {
  const dir = tempDir();
  const reviewDir = path.join(dir, 'queue', 'review');
  fs.mkdirSync(reviewDir, { recursive: true });
  fs.writeFileSync(path.join(reviewDir, 'old.json'), '{}');
  const oldTime = new Date('2026-08-17T00:00:00.000Z');
  fs.utimesSync(path.join(reviewDir, 'old.json'), oldTime, oldTime);

  const health = computeQueueHealth(dir, new Date('2026-08-20T00:00:00.000Z'));
  assert.equal(health.oldestReviewAgeSec, 3 * 24 * 60 * 60);
  assert.equal(health.oldestPendingAgeSec, null); // no pending/ dir at all
});

test('computeSelfAuditActivity only returns entries whose reportedAt falls in the window', () => {
  const dir = tempDir();
  const coveragePath = path.join(dir, 'self-audit-coverage.json');
  fs.writeFileSync(coveragePath, JSON.stringify({
    'arch_import::harness-search-zero-results': { reportedAt: '2026-08-20T05:00:00.000Z', taskId: 'pipeline-self-audit-1' },
    'project_search::fabricated-ungrounded-claim': { reportedAt: '2026-08-19T05:00:00.000Z', taskId: 'pipeline-self-audit-2' },
  }));

  const activity = computeSelfAuditActivity(coveragePath, '2026-08-20T00:00:00.000Z', '2026-08-21T00:00:00.000Z');
  assert.equal(activity.length, 1);
  assert.equal(activity[0].taskId, 'pipeline-self-audit-1');
});

test('computeSelfAuditActivity on a missing coverage file returns an empty array, not a throw', () => {
  assert.deepEqual(computeSelfAuditActivity('/does/not/exist.json', '2026-08-20T00:00:00.000Z', '2026-08-21T00:00:00.000Z'), []);
});

test('computeBlockedPatterns groups junk tasks by the same signature pipeline-self-audit.js clusters on', () => {
  const tasks = [
    { classification: 'junk', source: 'arch_import', history: [{ stage: 'harness-search', detail: '3 quer(y/ies), 0 hit(s), 0 file(s)' }] },
    { classification: 'junk', source: 'arch_import', history: [{ stage: 'harness-search', detail: '2 quer(y/ies), 0 hit(s), 0 file(s)' }] },
    { classification: 'junk', source: 'manual', blockedReason: 'The draft fabricates a repo that does not exist.' },
    { classification: 'benefit', source: 'manual' }, // not junk -- excluded
  ];
  const result = computeBlockedPatterns(tasks);
  assert.equal(result.totalJunk, 3);
  assert.deepEqual(result.patterns, [
    { signature: 'arch_import::harness-search-zero-results', count: 2 },
    { signature: 'manual::fabricated-ungrounded-claim', count: 1 },
  ]);
  assert.equal(result.uncategorized, 0);
});

test('renderMarkdown includes Queue Health, Failure Patterns, and Self-Audit Activity sections when given the data', () => {
  const md = renderMarkdown({
    period: 'hourly',
    startIso: '2026-08-20T10:00:00.000Z',
    endIso: '2026-08-20T11:00:00.000Z',
    tasks: [{ id: 't1', source: 'arch_import', classification: 'junk', history: [{ stage: 'harness-search', detail: '0 hit(s), 0 file(s)' }] }],
    downtime: { pipelineDownSec: 0, pipelineDownIntervals: [], perInstanceDownSec: {} },
    timeAccounting: null,
    queueHealth: { counts: { pending: 0, drafting: 0, review: 5, approved: 0, 'awaiting-confirm': 0, 'needs-clarification': 0, blocked: 10 }, oldestReviewAgeSec: 4 * 3600, oldestPendingAgeSec: null },
    selfAuditActivity: [{ signature: 'arch_import::harness-search-zero-results', taskId: 'pipeline-self-audit-1', reportedAt: '2026-08-20T10:30:00.000Z' }],
    blockedPatterns: { patterns: [{ signature: 'arch_import::harness-search-zero-results', count: 1 }], uncategorized: 0, totalJunk: 1 },
  });
  assert.match(md, /## Queue Health/);
  assert.match(md, /review: 5/);
  assert.match(md, /unusually old/); // 4h oldest review item should trip the warning
  assert.match(md, /## Failure Patterns/);
  assert.match(md, /arch_import::harness-search-zero-results.*1\/1/);
  assert.match(md, /## Self-Audit Activity/);
  assert.match(md, /pipeline-self-audit-1/);
});

// Estimated Anthropic API Cost section (2026-08-23, Grimmethy: "We should track it in the
// hourly/daily/weekly logs").
test('renderMarkdown includes an Estimated API Cost by Source section using the hypothetical (real + local-estimate) figure', () => {
  const md = renderMarkdown({
    period: 'hourly',
    startIso: '2026-08-20T10:00:00.000Z',
    endIso: '2026-08-20T11:00:00.000Z',
    tasks: [{ id: 't1', source: 'manual', classification: 'benefit' }],
    downtime: { pipelineDownSec: 0, pipelineDownIntervals: [], perInstanceDownSec: {} },
    timeAccounting: {
      bucketSec: { benefit: 60 }, bucketCalls: { benefit: 1 },
      bucketCostUsd: { benefit: 0.42, junk: 0, filtering: 0, housekeeping: 0, unclear: 0, 'in-progress': 0 },
      totalCostUsd: 0.42, callsWithCost: 1, costBySource: [{ source: 'manual', costUsd: 0.42, calls: 1 }],
      bucketHypotheticalCostUsd: { benefit: 0.42, junk: 0, filtering: 0, housekeeping: 0, unclear: 0, 'in-progress': 0 },
      totalHypotheticalCostUsd: 0.42, callsWithHypotheticalCost: 1,
      hypotheticalCostBySource: [{ source: 'manual', costUsd: 0.42, calls: 1 }],
    },
    queueHealth: null, selfAuditActivity: [], blockedPatterns: { patterns: [], uncategorized: 0, totalJunk: 0 },
  });
  assert.match(md, /## Estimated API Cost by Source \(if every call had used the API\)/);
  assert.match(md, /\$0\.4200/);
  assert.match(md, /manual: \$0\.4200 \(1 call\(s\)\)/);
});

// 2026-08-23, Grimmethy: "I'd like the main time tracking data frame to also include an
// estimated token cost for that period" -- cost belongs INLINE in the wall-clock-time
// bucket line itself, not only in a separate section repeating the same buckets.
// Clarified same day: "I'd like estimates for if we had used the API. Even if we used
// the local models" -- so the inline figure is the HYPOTHETICAL one (covers a bucket
// that ran entirely on local models too), not real-spend-only.
test('renderMarkdown folds the hypothetical (real + local-estimate) cost directly into the wall-clock-time bucket line', () => {
  const md = renderMarkdown({
    period: 'hourly',
    startIso: '2026-08-20T10:00:00.000Z',
    endIso: '2026-08-20T11:00:00.000Z',
    tasks: [{ id: 't1', source: 'manual', classification: 'benefit' }],
    downtime: { pipelineDownSec: 0, pipelineDownIntervals: [], perInstanceDownSec: {} },
    timeAccounting: {
      bucketSec: { benefit: 60, junk: 30 }, bucketCalls: { benefit: 1, junk: 2 },
      bucketCostUsd: { benefit: 0.30, junk: 0, filtering: 0, housekeeping: 0, unclear: 0, 'in-progress': 0 },
      totalCostUsd: 0.30, callsWithCost: 1, costBySource: [{ source: 'manual', costUsd: 0.30, calls: 1 }],
      // Junk's bucket is entirely LOCAL-model driven (no real Claude spend, cost_usd=0)
      // but still has a real hypothetical estimate -- this is exactly the case that used
      // to render as nothing at all before this feature.
      bucketHypotheticalCostUsd: { benefit: 0.30, junk: 0.05, filtering: 0, housekeeping: 0, unclear: 0, 'in-progress': 0 },
      totalHypotheticalCostUsd: 0.35, callsWithHypotheticalCost: 3,
      hypotheticalCostBySource: [{ source: 'manual', costUsd: 0.35, calls: 3 }],
    },
    queueHealth: null, selfAuditActivity: [], blockedPatterns: { patterns: [], uncategorized: 0, totalJunk: 0 },
  });
  const timeSection = md.split('## Junk vs. Benefit (by real wall-clock time')[1].split('## ')[0];
  assert.match(timeSection, /Benefit: 1m \(1 call\(s\), \$0\.3000 est\. if API\)/);
  // Junk ran entirely on local models (no real Claude spend) but must STILL show its
  // hypothetical estimate -- this is the exact gap the "even if local" clarification closed.
  assert.match(timeSection, /Junk: 30s \(2 call\(s\), \$0\.0500 est\. if API\)/);
  assert.match(timeSection, /\*\*Total if every call this period had used the Anthropic API: \$0\.3500\*\*/);
  assert.match(timeSection, /of which \$0\.3000 was REAL spend/);
});

test('renderMarkdown reports plainly when no model calls have a usable cost estimate at all this period', () => {
  const md = renderMarkdown({
    period: 'hourly',
    startIso: '2026-08-20T10:00:00.000Z',
    endIso: '2026-08-20T11:00:00.000Z',
    tasks: [],
    downtime: { pipelineDownSec: 0, pipelineDownIntervals: [], perInstanceDownSec: {} },
    timeAccounting: {
      bucketSec: {}, bucketCalls: {}, bucketCostUsd: {}, totalCostUsd: 0, callsWithCost: 0, costBySource: [],
      bucketHypotheticalCostUsd: {}, totalHypotheticalCostUsd: 0, callsWithHypotheticalCost: 0, hypotheticalCostBySource: [],
    },
    queueHealth: null, selfAuditActivity: [], blockedPatterns: { patterns: [], uncategorized: 0, totalJunk: 0 },
  });
  assert.match(md, /## Estimated API Cost by Source \(if every call had used the API\)/);
  assert.match(md, /No model calls with a usable token\/cost estimate this period/);
});

test('buildPlainEnglishSummary mentions the hypothetical (if-API) cost estimate, distinguishing real spend from local-call estimate', () => {
  const summary = buildPlainEnglishSummary({
    period: 'hourly',
    tasks: [{ classification: 'benefit', title: 'Ship a real fix' }],
    byClassification: { benefit: 1, filtering: 0, junk: 0, housekeeping: 0, unclear: 0 },
    blockedPatterns: { patterns: [], uncategorized: 0, totalJunk: 0 },
    downtime: { pipelineDownSec: 0 },
    timeAccounting: { totalCostUsd: 0.30, callsWithCost: 1, totalHypotheticalCostUsd: 0.35, callsWithHypotheticalCost: 3 },
  });
  assert.match(summary, /\$0\.3500/);
  assert.match(summary, /\$0\.3000 of that was REAL Claude spend/);
});

test('buildPlainEnglishSummary describes an all-local period honestly (real spend $0, but a real hypothetical estimate)', () => {
  const summary = buildPlainEnglishSummary({
    period: 'hourly',
    tasks: [{ classification: 'benefit', title: 'Ship a real fix' }],
    byClassification: { benefit: 1, filtering: 0, junk: 0, housekeeping: 0, unclear: 0 },
    blockedPatterns: { patterns: [], uncategorized: 0, totalJunk: 0 },
    downtime: { pipelineDownSec: 0 },
    timeAccounting: { totalCostUsd: 0, callsWithCost: 0, totalHypotheticalCostUsd: 0.05, callsWithHypotheticalCost: 2 },
  });
  assert.match(summary, /\$0\.0500/);
  assert.match(summary, /actually ran locally, free/);
});

test('buildPlainEnglishSummary says nothing about cost when there is no usable token/cost data at all this period', () => {
  const summary = buildPlainEnglishSummary({
    period: 'hourly',
    tasks: [{ classification: 'benefit', title: 'Ship a real fix' }],
    byClassification: { benefit: 1, filtering: 0, junk: 0, housekeeping: 0, unclear: 0 },
    blockedPatterns: { patterns: [], uncategorized: 0, totalJunk: 0 },
    downtime: { pipelineDownSec: 0 },
    timeAccounting: { totalCostUsd: 0, callsWithCost: 0, totalHypotheticalCostUsd: 0, callsWithHypotheticalCost: 0 },
  });
  assert.doesNotMatch(summary, /Anthropic API/);
});

// Plain-English period summary (2026-08-20, Grimmethy: "Every time tracking entry should
// contain a plain english description of the specific benefit and results of that
// period. This includes hourly, daily and weekly reports").

test('buildPlainEnglishSummary names real task titles for benefit tasks, not just a count', () => {
  const summary = buildPlainEnglishSummary({
    period: 'hourly',
    tasks: [
      { classification: 'benefit', title: 'Fix silent-catch-block in budget-monitor.js' },
      { classification: 'filtering' },
      { classification: 'filtering' },
      { classification: 'junk' },
    ],
    byClassification: { benefit: 1, filtering: 2, junk: 1, housekeeping: 0, unclear: 0 },
    blockedPatterns: { patterns: [], uncategorized: 1, totalJunk: 1 },
    downtime: { pipelineDownSec: 0, pipelineDownIntervals: [], perInstanceDownSec: {} },
  });
  assert.match(summary, /This hour, the pipeline completed 4 tasks\./);
  assert.match(summary, /Fix silent-catch-block in budget-monitor\.js/);
  assert.match(summary, /2 scanner alerts were correctly identified as false positives/);
  assert.match(summary, /ran continuously with no detected downtime/);
});

test('buildPlainEnglishSummary calls out a dominant failure pattern by name', () => {
  const summary = buildPlainEnglishSummary({
    period: 'daily',
    tasks: Array.from({ length: 21 }, () => ({ classification: 'junk' })),
    byClassification: { benefit: 0, filtering: 0, junk: 21, housekeeping: 0, unclear: 0 },
    blockedPatterns: { patterns: [{ signature: 'arch_import::harness-search-zero-results', count: 19 }], uncategorized: 2, totalJunk: 21 },
    downtime: { pipelineDownSec: 0, pipelineDownIntervals: [], perInstanceDownSec: {} },
  });
  assert.match(summary, /No task this period shipped a real fix/);
  assert.match(summary, /90% of which shared the same "arch_import::harness-search-zero-results" failure pattern/);
  assert.match(summary, /likely one root cause, not 19 independent problems/);
});

test('buildPlainEnglishSummary reports downtime plainly when it happened', () => {
  const summary = buildPlainEnglishSummary({
    period: 'weekly',
    tasks: [{ classification: 'benefit', title: 'Something shipped' }],
    byClassification: { benefit: 1, filtering: 0, junk: 0, housekeeping: 0, unclear: 0 },
    blockedPatterns: { patterns: [], uncategorized: 0, totalJunk: 0 },
    downtime: { pipelineDownSec: 3600, pipelineDownIntervals: [], perInstanceDownSec: {} },
  });
  assert.match(summary, /was down for 1h during this period/);
});

test('buildPlainEnglishSummary handles a completely empty period honestly, including downtime as a likely cause', () => {
  const summary = buildPlainEnglishSummary({
    period: 'hourly',
    tasks: [],
    byClassification: { benefit: 0, filtering: 0, junk: 0, housekeeping: 0, unclear: 0 },
    blockedPatterns: { patterns: [], uncategorized: 0, totalJunk: 0 },
    downtime: { pipelineDownSec: 1800, pipelineDownIntervals: [], perInstanceDownSec: {} },
  });
  assert.match(summary, /completed no tasks/);
  assert.match(summary, /down for 30m during that stretch/);
});

test('renderMarkdown includes a ## Summary section with the plain-English narrative', () => {
  const md = renderMarkdown({
    period: 'daily',
    startIso: '2026-08-20T00:00:00.000Z',
    endIso: '2026-08-21T00:00:00.000Z',
    tasks: [{ id: 't1', source: 'observability_fix', classification: 'benefit', title: 'Fix silent catch in worker.js' }],
    downtime: { pipelineDownSec: 0, pipelineDownIntervals: [], perInstanceDownSec: {} },
    timeAccounting: null,
  });
  assert.match(md, /## Summary/);
  assert.match(md, /Fix silent catch in worker\.js/);
  // Summary section must come before the By Source breakdown -- the narrative is the
  // headline, not an afterthought at the bottom.
  assert.ok(md.indexOf('## Summary') < md.indexOf('## By Source'));
});

// Local-timezone rendering (2026-08-20, Grimmethy: "We should change the time readout on
// time reports to match the systems time zone"). Tests compute their own expected string
// the same way fmtLocal does (via toLocaleString), not a hardcoded zone abbreviation, so
// they pass regardless of which timezone the machine running them is actually set to.

function expectedLocal(iso) {
  return new Date(iso).toLocaleString('en-US', {
    year: 'numeric', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit',
    timeZoneName: 'short',
  });
}

test('fmtLocal renders an ISO timestamp in the system\'s own local timezone, not raw UTC', () => {
  const iso = '2026-08-20T18:41:00.023Z';
  assert.equal(fmtLocal(iso), expectedLocal(iso));
  // Whatever the local rendering is, it must not just be the bare ISO/Z string passed
  // through unchanged -- that's the exact bug being fixed.
  assert.notEqual(fmtLocal(iso), iso);
});

test('fmtLocal falls back to the raw string for an unparseable timestamp rather than throwing', () => {
  assert.equal(fmtLocal('not-a-real-timestamp'), 'not-a-real-timestamp');
});

test('renderMarkdown\'s header renders start/end in local time, not raw UTC ISO strings', () => {
  const startIso = '2026-08-20T17:00:00.000Z';
  const endIso = '2026-08-20T18:00:00.000Z';
  const md = renderMarkdown({
    period: 'hourly', startIso, endIso,
    tasks: [], downtime: { pipelineDownSec: 0, pipelineDownIntervals: [], perInstanceDownSec: {} }, timeAccounting: null,
  });
  assert.match(md, new RegExp(`# Hourly Report — ${expectedLocal(startIso).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} to ${expectedLocal(endIso).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.doesNotMatch(md, /2026-08-20T17:00:00\.000Z/);
});

test('renderMarkdown renders a downtime interval and self-audit activity timestamp in local time too', () => {
  const md = renderMarkdown({
    period: 'hourly',
    startIso: '2026-08-20T17:00:00.000Z',
    endIso: '2026-08-20T18:00:00.000Z',
    tasks: [],
    downtime: {
      pipelineDownSec: 600,
      pipelineDownIntervals: [{ from: '2026-08-20T17:10:00.000Z', to: '2026-08-20T17:20:00.000Z' }],
      perInstanceDownSec: {},
    },
    timeAccounting: null,
    selfAuditActivity: [{ signature: 'arch_import::harness-search-zero-results', taskId: 'pipeline-self-audit-1', reportedAt: '2026-08-20T17:05:00.000Z' }],
  });
  assert.match(md, new RegExp(expectedLocal('2026-08-20T17:10:00.000Z').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(md, new RegExp(expectedLocal('2026-08-20T17:05:00.000Z').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(md, /2026-08-20T17:10:00\.000Z/);
  assert.doesNotMatch(md, /2026-08-20T17:05:00\.000Z/);
});
