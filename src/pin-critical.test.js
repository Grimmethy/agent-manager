'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const cs = require('./critical-state.js');
const { checkCriticalBeforePin, criticalBeforePin } = require('./pin-critical.js');

const MODULE = path.join(__dirname, 'pin-critical.js');

// Only the owner's own setter (setBy 'operator-ui') adds an item; any other caller is recorded as a suggestion.
const OWNER = 'operator-ui';

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pin-critical-'));
  fs.mkdirSync(path.join(dir, 'queue', 'pending'), { recursive: true });
  return dir;
}

function writeRecord(dir, id) {
  const file = path.join(dir, 'queue', 'pending', `${id}.json`);
  fs.writeFileSync(file, JSON.stringify({ id, title: id }));
  return file;
}

test('a record on the critical list is true', () => {
  const dir = sandbox();
  const file = writeRecord(dir, 'CRIT-1');
  const set = cs.setCritical({ type: 'task', id: 'CRIT-1', setBy: OWNER }, dir, new Date());
  assert.equal(set.ok, true, set.error);
  assert.equal(criticalBeforePin({ pipelineDir: dir, recordFile: file }), true);
  assert.equal(checkCriticalBeforePin({ pipelineDir: dir, recordFile: file }).error, undefined);
});

test('a record not on the critical list is false with no error', () => {
  const dir = sandbox();
  const file = writeRecord(dir, 'PLAIN-1');
  const r = checkCriticalBeforePin({ pipelineDir: dir, recordFile: file });
  assert.equal(r.before, false);
  assert.equal(r.error, undefined);
});

test('an unreadable critical list is false with an error and does not throw', () => {
  const dir = sandbox();
  const file = writeRecord(dir, 'CRIT-2');
  const statePath = cs._statePath(dir);
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, '{ not json');
  let r;
  assert.doesNotThrow(() => { r = checkCriticalBeforePin({ pipelineDir: dir, recordFile: file }); });
  assert.equal(r.before, false);
  assert.ok(r.error);
});

test('a missing record is false with an error and does not throw', () => {
  const dir = sandbox();
  let r;
  assert.doesNotThrow(() => { r = checkCriticalBeforePin({ pipelineDir: dir, recordFile: path.join(dir, 'nope.json') }); });
  assert.equal(r.before, false);
  assert.ok(r.error);
});

test('the command exits 0 for a listed record and 1 for an unlisted one', () => {
  const dir = sandbox();
  const listed = writeRecord(dir, 'CRIT-3');
  const plain = writeRecord(dir, 'PLAIN-3');
  const set = cs.setCritical({ type: 'task', id: 'CRIT-3', setBy: OWNER }, dir, new Date());
  assert.equal(set.ok, true, set.error);
  assert.equal(spawnSync(process.execPath, [MODULE, dir, listed]).status, 0);
  assert.equal(spawnSync(process.execPath, [MODULE, dir, plain]).status, 1);
});

test('the pin gate calls pin-critical.js only behind the CRITICAL_BORROW_TICKS condition, and the skip line stays', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'local-worker.sh'), 'utf8');
  const start = src.indexOf('critical_before_pin() {');
  assert.ok(start >= 0, 'critical_before_pin is defined');
  const body = src.slice(start, src.indexOf('\n}\n', start));
  const guard = body.indexOf('CRITICAL_BORROW_TICKS:-0}" -gt 0');
  const call = body.indexOf('pin-critical.js');
  assert.ok(guard >= 0 && call > guard, 'pin-critical.js is called after the CRITICAL_BORROW_TICKS guard');
  assert.ok(src.includes('pin gate: skipping'), 'the pin gate skip line is still there');
});
