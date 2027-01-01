'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { findAlreadyOnBase, alreadyOnMainLine } = require('./split-chain');

const piece = (rawText) => ({ promptContext: { rawText } });
const BASE = 'function mergeNodeWorkLog() {}\nmodule.exports = { mergeNodeWorkLog, other };';
const ADD = 'Add mergeNodeWorkLog(taskId, workLog, nodeId, receivedAt) to src/work-log.js.';

test('drops a build piece whose function is already exported on main', () => {
  const r = findAlreadyOnBase([piece(ADD), piece('Wire the caller.')], () => BASE);
  assert.deepEqual(r.dropped, [{ name: 'mergeNodeWorkLog', file: 'src/work-log.js' }]);
  assert.equal(r.kept.length, 1);
  assert.deepEqual(r.readFailures, []);
});

test('keeps a change piece even when the function is exported on main', () => {
  const r = findAlreadyOnBase([piece('Change mergeNodeWorkLog so that it merges, in src/work-log.js.')], () => BASE);
  assert.deepEqual(r.dropped, []);
  assert.equal(r.kept.length, 1);
});

test('keeps a name that appears in the base file but is not exported', () => {
  const r = findAlreadyOnBase([piece(ADD)], () => 'function mergeNodeWorkLog() {} // mergeNodeWorkLog is not exported yet');
  assert.deepEqual(r.dropped, []);
  assert.equal(r.kept.length, 1);
});

test('recognises exports.<name> as an export', () => {
  const r = findAlreadyOnBase([piece(ADD)], () => 'exports.mergeNodeWorkLog = function () {};');
  assert.deepEqual(r.dropped, [{ name: 'mergeNodeWorkLog', file: 'src/work-log.js' }]);
});

test('keeps the piece and records a read failure when the base file cannot be read', () => {
  const r = findAlreadyOnBase([piece(ADD)], () => { throw new Error('no such file'); });
  assert.deepEqual(r.dropped, []);
  assert.equal(r.kept.length, 1);
  assert.deepEqual(r.readFailures, [{ name: 'mergeNodeWorkLog', file: 'src/work-log.js' }]);
});

test('formats the dropped line exactly', () => {
  assert.equal(
    alreadyOnMainLine({ name: 'mergeNodeWorkLog', file: 'src/work-log.js' }),
    'ALREADY ON MAIN, do not build again: mergeNodeWorkLog in src/work-log.js',
  );
});

test('keeps a change piece without recording a read failure even when the base reader throws for invalid paths', () => {
  const changePiece = 'Change mergeNodeWorkLog in src/work-log.js.';
  const r = findAlreadyOnBase([piece(changePiece)], (path) => {
    if (path === undefined) throw new Error('no path provided');
    return BASE;
  });
  assert.deepEqual(r.dropped, []);
  assert.equal(r.kept.length, 1);
  assert.deepEqual(r.readFailures, []);
});

test('drops a build piece when the function is the sole export on main', () => {
  const r = findAlreadyOnBase([piece(ADD)], () => 'function mergeNodeWorkLog() {}\nmodule.exports = { mergeNodeWorkLog };');
  assert.deepEqual(r.dropped, [{ name: 'mergeNodeWorkLog', file: 'src/work-log.js' }]);
  assert.equal(r.kept.length, 0);
  assert.deepEqual(r.readFailures, []);
});
