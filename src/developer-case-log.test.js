'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const log = require('./developer-case-log.js');

const ENV = 'AGENT_MANAGER_DEVELOPER_CASES';
const FIELDS = ['at', 'type', 'taskId', 'featureId', 'level', 'causeClass', 'action', 'outcome'];

function withEnv(value, fn) {
  const prev = process.env[ENV];
  if (value === undefined) delete process.env[ENV];
  else process.env[ENV] = value;
  try { return fn(); } finally {
    if (prev === undefined) delete process.env[ENV];
    else process.env[ENV] = prev;
  }
}

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'dcl-test-')); }

function captureWarn(fn) {
  const warns = [];
  const orig = console.warn;
  console.warn = (...args) => warns.push(args.join(' '));
  try { return { result: fn(), warns }; } finally { console.warn = orig; }
}

test('disabled by an off value: nothing is written', () => {
  const dir = tmpDir();
  for (const v of ['off', '0', 'false']) {
    const ok = withEnv(v, () => log.logDeveloperCase({ type: 'case', taskId: 'HUB0001' }, dir));
    assert.equal(ok, false, v);
  }
  assert.equal(fs.existsSync(log.developerCaseAuditPath(dir)), false);
});

test('unset switch writes one NDJSON line with only the eight entry fields', () => {
  const dir = tmpDir();
  const ok = withEnv(undefined, () => log.logDeveloperCase({
    at: '2026-12-01T00:00:00.000Z', type: 'case', taskId: 'HUB1', featureId: 'F1',
    level: 'design-gap', causeClass: 'missing-file', action: 'send-back', outcome: 'pending',
    taskText: 'owner private notes', filePath: '/secret/path.js',
  }, dir));
  assert.equal(ok, true);
  const lines = fs.readFileSync(log.developerCaseAuditPath(dir), 'utf8').split('\n').filter(Boolean);
  assert.equal(lines.length, 1);
  const parsed = JSON.parse(lines[0]);
  assert.deepEqual(Object.keys(parsed).sort(), [...FIELDS].sort());
  assert.ok(!lines[0].includes('owner private notes'));
  assert.ok(!lines[0].includes('/secret/path.js'));
});

test('an invalid switch value falls back to on', () => {
  const dir = tmpDir();
  const result = captureWarn(() => withEnv('banana', () => log.logDeveloperCase({ type: 'case', taskId: 'HUB2' }, dir))).result;
  assert.equal(result, true);
  assert.equal(fs.existsSync(log.developerCaseAuditPath(dir)), true);
});

test('unwritable pipeline dir returns false, does not throw, and the warning carries no path', () => {
  const dir = tmpDir();
  const blocker = path.join(dir, 'not-a-dir');
  fs.writeFileSync(blocker, 'x');
  const { result, warns } = captureWarn(() => withEnv(undefined, () => log.logDeveloperCase({ type: 'case', taskId: 'HUB3' }, blocker)));
  assert.equal(result, false);
  assert.equal(warns.length, 1);
  assert.ok(!warns[0].includes(blocker));
  assert.ok(!warns[0].includes(dir));
});

test('protected case: design-gap without causeClass and unknown level are still counted', () => {
  const dir = tmpDir();
  const cases = [
    { type: 'case', taskId: 'HUB10', level: 'design-gap', outcome: 'pending' },
    { type: 'case', taskId: 'HUB11', level: 'weird-level', causeClass: 'x', outcome: 'solved' },
    { type: 'case', taskId: 'HUB12', level: 'feature-developer', causeClass: 'missing-file', outcome: 'solved' },
    { type: 'case', taskId: 'HUB13', level: 'general-developer', causeClass: 'missing-file', outcome: 'pending' },
  ];
  withEnv(undefined, () => { for (const c of cases) assert.equal(log.logDeveloperCase(c, dir), true); });
  const { entries, malformed } = log.readDeveloperCaseLog(dir);
  assert.equal(malformed, 0);
  const counts = log.countSolves(entries);
  assert.equal(counts.total, 4);
  assert.equal(counts.solved, 2);
  assert.equal(counts.byLevel['design-gap'].total, 1);
  assert.equal(counts.byLevel.unknown.total, 1);
  assert.equal(counts.byLevel.unknown.solved, 1);
  assert.equal(counts.byLevel['feature-developer'].solved, 1);
  assert.equal(counts.byLevel['general-developer'].total, 1);
  assert.equal(counts.byCause.unknown.total, 1);
  assert.equal(counts.byCause['missing-file'].total, 2);
  const line = log.formatSolveRateLine(counts);
  assert.ok(line.includes('design-gap 0/1'), line);
  assert.ok(line.includes('unknown 1/1'), line);
  assert.ok(line.includes('feature-developer 1/1'), line);
  assert.ok(line.includes('general-developer 0/1'), line);
});

test('formatSolveRateLine with no cases says so', () => {
  assert.equal(log.formatSolveRateLine(log.countSolves([])), 'Developer cases: none logged');
});

test('malformed lines are skipped and counted; days filter drops only old dated entries', () => {
  const dir = tmpDir();
  withEnv(undefined, () => {
    log.logDeveloperCase({ at: '2000-01-01T00:00:00.000Z', type: 'case', taskId: 'OLD' }, dir);
    log.logDeveloperCase({ at: new Date().toISOString(), type: 'case', taskId: 'NEW' }, dir);
  });
  fs.appendFileSync(log.developerCaseAuditPath(dir), 'not json\n');
  const all = log.readDeveloperCaseLog(dir);
  assert.equal(all.entries.length, 2);
  assert.equal(all.malformed, 1);
  const recent = log.readDeveloperCaseLog(dir, { days: 7 });
  assert.deepEqual(recent.entries.map((e) => e.taskId), ['NEW']);
  assert.equal(recent.malformed, 1);
});

test('open rows are not tried yet: three open cases give none tried yet, 3 open', () => {
  const entries = [
    { type: 'case', taskId: 'HUB30', outcome: 'open' },
    { type: 'case', taskId: 'HUB31', outcome: 'open' },
    { type: 'case', taskId: 'HUB32', outcome: 'open' },
  ];
  assert.equal(log.formatSolveRateLine(log.countSolves(entries)), 'Developer cases: none tried yet, 3 open');
});

test('an open row and a solved row of one task count once, as solved, with no open text', () => {
  const entries = [
    { type: 'case', taskId: 'HUB40', level: 'feature-developer', outcome: 'open' },
    { type: 'case', taskId: 'HUB40', level: 'feature-developer', outcome: 'solved' },
  ];
  const counts = log.countSolves(entries);
  assert.equal(counts.total, 1);
  assert.equal(counts.solved, 1);
  assert.equal(counts.open, 0);
  const line = log.formatSolveRateLine(counts);
  assert.ok(line.startsWith('Developer cases 1/1 solved'), line);
  assert.ok(!line.includes('open'), line);
});

test('solved cases with an open one show the open count once at the end', () => {
  const entries = [
    { type: 'case', taskId: 'HUB60', outcome: 'solved' },
    { type: 'case', taskId: 'HUB61', outcome: 'solved' },
    { type: 'case', taskId: 'HUB62', outcome: 'open' },
  ];
  const line = log.formatSolveRateLine(log.countSolves(entries));
  assert.ok(line.startsWith('Developer cases 2/2 solved'), line);
  assert.ok(line.endsWith(', 1 open'), line);
});

test('an unknown outcome still counts in the total', () => {
  const counts = log.countSolves([{ type: 'case', taskId: 'HUB50', outcome: 'mystery' }]);
  assert.equal(counts.total, 1);
  assert.equal(counts.solved, 0);
});

test('no timers in the module', () => {
  const src = fs.readFileSync(path.join(__dirname, 'developer-case-log.js'), 'utf8');
  assert.doesNotMatch(src, /setInterval|setTimeout|schedule\.every/);
});

test('CLI --json prints total and per-level counts', () => {
  const dir = tmpDir();
  withEnv(undefined, () => {
    log.logDeveloperCase({ type: 'case', taskId: 'HUB20', level: 'design-gap', outcome: 'solved' }, dir);
  });
  const env = { ...process.env, AGENT_MANAGER_PIPELINE_DIR: dir };
  delete env[ENV];
  const out = execFileSync(process.execPath, [path.join(__dirname, 'developer-case-log.js'), '--json'], { env, encoding: 'utf8' });
  const counts = JSON.parse(out);
  assert.equal(counts.total, 1);
  assert.equal(counts.solved, 1);
  assert.equal(counts.byLevel['design-gap'].solved, 1);
  assert.equal(counts.malformed, 0);
});

test('CLI --line prints one line over several projects: each folder counted once, a folder without a log counts nothing', () => {
  const [a, b, empty] = [tmpDir(), tmpDir(), tmpDir()];
  withEnv(undefined, () => {
    log.logDeveloperCase({ type: 'case', taskId: 't1', level: 'feature-developer', outcome: 'solved' }, a);
    log.logDeveloperCase({ type: 'case', taskId: 't2', level: 'feature-developer', outcome: 'passed-up' }, b);
    log.logDeveloperCase({ type: 'case', taskId: 't3', level: 'general-developer', outcome: 'solved' }, b);
  });
  const run = (...dirs) => execFileSync(process.execPath, [path.join(__dirname, 'developer-case-log.js'), '--line', ...dirs], { encoding: 'utf8' });
  assert.equal(run(a, b, empty, a), 'Developer cases 2/3 solved · feature-developer 1/2 · general-developer 1/1 · design-gap 0/0\n');
  assert.equal(run(empty), 'Developer cases: none logged\n');
});
