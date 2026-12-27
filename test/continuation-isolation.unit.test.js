'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Every state path and HOME point at a fresh temp directory so nothing touches the real machine.
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'continuation-isolation-'));
process.env.HOME = path.join(tmpRoot, 'home');
fs.mkdirSync(process.env.HOME, { recursive: true });
const stateDir = path.join(tmpRoot, 'state');
const pipelineDir = path.join(tmpRoot, 'pipeline');
fs.mkdirSync(stateDir, { recursive: true });
fs.mkdirSync(pipelineDir, { recursive: true });

const {
  validateReject,
  writeHandoff,
  readHandoff,
  buildWorktreeContext,
  HANDOFF_FILENAME,
} = require('../src/lib/continuation-isolation.js');

test('validateReject: absent or empty quote is invalid', () => {
  assert.equal(validateReject({}, 'some task text'), false);
  assert.equal(validateReject({ quote: '' }, 'some task text'), false);
  assert.equal(validateReject(null, 'some task text'), false);
});

test('validateReject: quote present in task text (case and whitespace normalized) is valid', () => {
  const taskText = 'The change MUST   use the atomic writer';
  assert.equal(validateReject({ quote: '  must use\nthe ATOMIC writer ' }, taskText), true);
});

test('validateReject: quote absent from task text is invalid', () => {
  assert.equal(validateReject({ quote: 'requires a database migration' }, 'The change MUST use the atomic writer'), false);
});

test('readHandoff: missing file returns null', () => {
  const emptyState = fs.mkdtempSync(path.join(tmpRoot, 'empty-'));
  assert.equal(readHandoff(emptyState, { pipelineDir }), null);
});

test('readHandoff: corrupt JSON returns null', () => {
  const corruptState = fs.mkdtempSync(path.join(tmpRoot, 'corrupt-'));
  fs.writeFileSync(path.join(corruptState, HANDOFF_FILENAME), '{ not valid json');
  assert.equal(readHandoff(corruptState, { pipelineDir }), null);
});

test('writeHandoff then readHandoff round-trips the same object', () => {
  const roundTripState = fs.mkdtempSync(path.join(tmpRoot, 'roundtrip-'));
  const handoff = { taskId: 'T-1', rejects: [{ quote: 'must use atomic writer' }], note: 'ok' };
  writeHandoff(roundTripState, handoff);
  assert.deepEqual(readHandoff(roundTripState, { pipelineDir }), handoff);
});

test('buildWorktreeContext: lists status paths under the verify label', () => {
  const runner = (cmd, args) => {
    assert.equal(cmd, 'git');
    assert.deepEqual(args, ['status', '--porcelain']);
    return ' M src/alpha.js\n?? src/beta.js\n';
  };
  const out = buildWorktreeContext(runner);
  assert.ok(out.includes('verify'), 'label should mention verify');
  assert.ok(out.includes('src/alpha.js'));
  assert.ok(out.includes('src/beta.js'));
});

test('buildWorktreeContext: throwing runner returns worktree unavailable', () => {
  const runner = () => { throw new Error('git exploded'); };
  assert.equal(buildWorktreeContext(runner), 'worktree unavailable');
});
