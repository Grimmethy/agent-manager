'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { readPipelineHistory, LOG_FILENAME } = require('./pipeline-history.js');
const {
  openFailureCase,
  listFailureCases,
  formatSince,
  renderFailureCaseRow,
  renderFailureCaseView,
} = require('./failure-case.js');

function tempPipeline() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'failure-case-'));
}

function logPath(dir) {
  return path.join(dir, 'instances', LOG_FILENAME);
}

test('openFailureCase with an entry developer records that holder', () => {
  const dir = tempPipeline();
  try {
    const rec = openFailureCase(dir, { taskId: 'T1', reasonClass: 'no-next-step', entry: { developer: 'dev-a' }, fallbackDeveloper: 'dev-g' });
    assert.strictEqual(rec.holder, 'dev-a');
    assert.deepStrictEqual(Object.keys(rec).sort(), ['holder', 'openedAt', 'reasonClass', 'stage', 'taskId']);
    assert.deepStrictEqual(listFailureCases(dir).map((r) => r.holder), ['dev-a']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('openFailureCase with no entry developer uses the general fallback', () => {
  const dir = tempPipeline();
  try {
    const rec = openFailureCase(dir, { taskId: 'T2', reasonClass: 'no-next-step', entry: {}, fallbackDeveloper: 'dev-general' });
    assert.strictEqual(rec.holder, 'dev-general');
    assert.strictEqual(listFailureCases(dir)[0].taskId, 'T2');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('openFailureCase with no holder returns null and writes failure-case-unwritten', () => {
  const dir = tempPipeline();
  try {
    assert.strictEqual(openFailureCase(dir, { taskId: 'T3', reasonClass: 'no-next-step' }), null);
    assert.strictEqual(readPipelineHistory(dir, { type: 'failure-case-unwritten' }).length, 1);
    assert.strictEqual(listFailureCases(dir).length, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('listFailureCases skips a corrupt line and returns the good ones', () => {
  const dir = tempPipeline();
  try {
    openFailureCase(dir, { taskId: 'T4', reasonClass: 'x', fallbackDeveloper: 'dev-g' });
    fs.appendFileSync(logPath(dir), '{"type":"failure-case", broken\n');
    openFailureCase(dir, { taskId: 'T5', reasonClass: 'y', fallbackDeveloper: 'dev-g' });
    assert.deepStrictEqual(listFailureCases(dir).map((r) => r.taskId), ['T4', 'T5']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the empty-state view renders its empty line in the capped container', () => {
  const html = renderFailureCaseView([]);
  assert.match(html, /No open failure cases/);
  assert.match(html, /style="max-width:375px"/);
  assert.strictEqual(listFailureCases(tempPipeline()).length, 0);
});

test('the container and row style strings are asserted', () => {
  const now = Date.parse('2026-12-22T12:00:00Z');
  const rec = { taskId: 'T6', reasonClass: 'x', holder: 'dev-a', openedAt: '2026-12-22T09:00:00Z' };
  const row = renderFailureCaseRow(rec, now);
  assert.match(row, /style="white-space:nowrap"/);
  const view = renderFailureCaseView([rec], now);
  assert.match(view, /style="max-width:375px"/);
  assert.ok(view.includes(row));
});

test('formatSince gives a short relative age', () => {
  const now = Date.parse('2026-12-22T12:00:00Z');
  assert.strictEqual(formatSince('2026-12-22T09:00:00Z', now), '3h');
  assert.strictEqual(formatSince('2026-12-22T11:30:00Z', now), '30m');
  assert.strictEqual(formatSince('2026-12-19T12:00:00Z', now), '3d');
  assert.strictEqual(formatSince('not a date', now), '?');
});

test('rows escape stored values', () => {
  const row = renderFailureCaseRow({ taskId: '<x>', reasonClass: 'a', holder: 'b', openedAt: '2026-12-22T09:00:00Z' }, Date.parse('2026-12-22T12:00:00Z'));
  assert.ok(row.includes('&lt;x&gt;'));
  assert.ok(!row.includes('<x>'));
});
