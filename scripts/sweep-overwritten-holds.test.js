'use strict';

// Tests for scripts/sweep-overwritten-holds.js. Fixtures live in a temp directory; nothing touches the real queue and no writer is called.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { sweep, parseArgs } = require('./sweep-overwritten-holds.js');

const SCRIPT = path.join(__dirname, 'sweep-overwritten-holds.js');

function ev(branch, sha, verdict, source) {
  return { type: 'verdict_recorded', at: '2026-12-21T00:00:00.000Z', branch, sha, verdict, source, taskId: null, project: 'fixture' };
}

// Builds <root>/queue/ (optional store) and <root>/queue-events/journal.jsonl from the given lines. Strings are written raw.
function fixture(lines, { store } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'overwritten-holds-'));
  const queue = path.join(root, 'queue');
  fs.mkdirSync(queue);
  if (store !== undefined) fs.writeFileSync(path.join(queue, 'branch-verdicts.json'), JSON.stringify(store));
  const journalDir = path.join(root, 'queue-events');
  fs.mkdirSync(journalDir);
  const body = lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n';
  fs.writeFileSync(path.join(journalDir, 'journal.jsonl'), body);
  return { root, queue, report: path.join(root, 'report.txt') };
}

test('fixture A: chat hold then worker merge on the same sha gives one finding', () => {
  const fx = fixture([ev('agent/a', 'X', 'hold', 'chat'), ev('agent/a', 'X', 'merge', 'worker')]);
  const r = sweep({ queueDir: fx.queue, reportPath: fx.report });
  assert.strictEqual(r.findings.length, 1);
  assert.strictEqual(r.findings[0].hold.where, 'journal.jsonl:1');
  assert.strictEqual(r.findings[0].merge.where, 'journal.jsonl:2');
  assert.ok(fs.readFileSync(fx.report, 'utf8').includes('findings: 1'));
});

test('fixture B: chat hold on X, then a new head Y and a merge on Y gives no finding', () => {
  const fx = fixture([ev('agent/b', 'X', 'hold', 'chat'), ev('agent/b', 'Y', 'merge', 'worker')]);
  const r = sweep({ queueDir: fx.queue, reportPath: fx.report });
  assert.strictEqual(r.findings.length, 0);
});

test('fixture C: a malformed journal line is counted and listed, and does not crash', () => {
  const fx = fixture([ev('agent/c', 'X', 'hold', 'manual'), 'not json', ev('agent/c', 'X', 'merge', 'deterministic')]);
  const r = sweep({ queueDir: fx.queue, reportPath: fx.report });
  assert.strictEqual(r.malformed.length, 1);
  assert.strictEqual(r.malformed[0].line, 2);
  assert.strictEqual(r.findings.length, 1);
  const text = fs.readFileSync(fx.report, 'utf8');
  assert.ok(text.includes('malformed lines: 1'));
  assert.ok(text.includes('journal.jsonl line 2'));
});

test('fixture D: no report argument prints usage, exits non-zero and writes nothing', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'overwritten-holds-cli-'));
  const res = spawnSync(process.execPath, [SCRIPT], { cwd, encoding: 'utf8' });
  assert.notStrictEqual(res.status, 0);
  assert.ok(res.stderr.includes('usage'));
  assert.deepStrictEqual(fs.readdirSync(cwd), []);
});

test('a missing journal throws and writes no report', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'overwritten-holds-nojournal-'));
  const queue = path.join(root, 'queue');
  fs.mkdirSync(queue);
  const report = path.join(root, 'report.txt');
  assert.throws(() => sweep({ queueDir: queue, reportPath: report }));
  assert.strictEqual(fs.existsSync(report), false);
});

test('a missing store is noted and the journal alone is used', () => {
  const fx = fixture([ev('agent/d', 'X', 'hold', 'chat'), ev('agent/d', 'X', 'merge', 'worker')]);
  const r = sweep({ queueDir: fx.queue, reportPath: fx.report });
  assert.strictEqual(r.findings.length, 1);
  assert.ok(fs.readFileSync(fx.report, 'utf8').includes('(absent)'));
});

test('parseArgs requires a report path and rejects unknown options', () => {
  assert.ok(parseArgs(['node', 'x']).error);
  assert.ok(parseArgs(['node', 'x', 'r.txt', '--bogus']).error);
  assert.strictEqual(parseArgs(['node', 'x', 'r.txt']).reportPath, 'r.txt');
});
