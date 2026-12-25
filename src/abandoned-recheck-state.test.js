'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { recheckAbandoned, loadState, saveState } = require('./abandoned-recheck.js');

const tmpPipeline = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'abandoned-state-'));
  fs.mkdirSync(path.join(d, 'queue', 'done'), { recursive: true });
  return d;
};
const statePath = (d) => path.join(d, 'queue', 'abandoned-recheck-state.json');
const queueFiles = (d, needle) => fs.readdirSync(path.join(d, 'queue')).filter((f) => f.includes(needle));
const run = (d) => recheckAbandoned({ pipelineDir: d, repoRoot: d, ctx: { mainBranch: 'main' }, git: () => '', now: Date.now(), env: {} });

test('malformed state is quarantined, reset, and logged without its bytes', () => {
  const d = tmpPipeline();
  fs.writeFileSync(statePath(d), 'SECRET-BYTES{not json');
  const out = run(d);
  assert.equal(out.stateReset, true);
  const corrupt = queueFiles(d, '.corrupt-');
  assert.equal(fs.readFileSync(path.join(d, 'queue', corrupt[0]), 'utf8'), 'SECRET-BYTES{not json');
  assert.equal(JSON.parse(fs.readFileSync(statePath(d), 'utf8')).abandoned.length, 0);
  assert.equal(corrupt.length, 1);
  assert.ok(/^abandoned-recheck-state\.json\.corrupt-[0-9]{4}-/.test(corrupt[0]));
  const log = fs.readFileSync(path.join(d, 'instances', 'pipeline-history.log'), 'utf8');
  const events = log.split('\n').filter((l) => l.includes('abandoned-recheck-state-malformed'));
  assert.equal(events.length, 1);
  assert.ok(events[0].includes(corrupt[0]));
  assert.equal(log.includes('SECRET-BYTES'), false);
});

test('missing state file: stateReset false, no quarantine, no malformed event', () => {
  const d = tmpPipeline();
  const out = run(d);
  assert.equal(out.stateReset, false);
  assert.deepEqual(queueFiles(d, '.corrupt-'), []);
  assert.equal(fs.existsSync(path.join(d, 'instances', 'pipeline-history.log')), false);
});

test('saveState then loadState round-trips and leaves no temp file', () => {
  const d = tmpPipeline();
  saveState(d, { scannedAtMs: 5, abandoned: ['a1', 'a1'], checked: { a1: '2026-01-01T00:00:00.000Z' }, keepFile: false });
  const st = loadState(d);
  assert.equal(st.scannedAtMs, 5);
  assert.deepEqual(st.abandoned, ['a1']);
  assert.deepEqual(st.checked, { a1: '2026-01-01T00:00:00.000Z' });
  assert.equal(st.stateReset, false);
  assert.deepEqual(queueFiles(d, '.tmp-'), []);
});

test('a failed saveState leaves no temp file behind', () => {
  const d = tmpPipeline();
  fs.mkdirSync(statePath(d)); // a directory at the state path makes the rename fail
  const warn = console.warn;
  console.warn = () => {};
  try { saveState(d, { scannedAtMs: 0, abandoned: [], checked: {}, keepFile: false }); }
  finally { console.warn = warn; }
  assert.deepEqual(queueFiles(d, '.tmp-'), []);
  assert.equal(fs.statSync(statePath(d)).isDirectory(), true);
});
