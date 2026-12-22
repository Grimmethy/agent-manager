'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { MAX_REVISION_RETRIES, BLOCK_REASON, decideRevision, recordRevisionBlock } = require('../critique-revision-retry.js');

const ORIGINAL = 'original draft: edit src/a.js find x replace y, long enough to be a real draft';
const BAD = { response: '', degenerate: 'empty' };
const GOOD = { response: 'revised draft: edit src/a.js find x replace z, a real corrected edit set', degenerate: false };
const SHORT = { response: 'ok', degenerate: false };

test('(a) one degenerate revision then a clean one: regenerate, then apply', () => {
  const streaks = {};
  const first = decideRevision({ reviseResult: BAD, original: ORIGINAL, attempt: 0, projectId: 'P1', pieceId: 'X', streaks });
  assert.equal(first.action, 'regenerate');
  const second = decideRevision({ reviseResult: GOOD, original: ORIGINAL, attempt: 1, projectId: 'P1', pieceId: 'X', streaks });
  assert.equal(second.action, 'apply');
});

test('(b) degenerate twice: two regenerates, then block, with exactly one blocked record', () => {
  const streaks = {};
  const a0 = decideRevision({ reviseResult: BAD, original: ORIGINAL, attempt: 0, projectId: 'P1', pieceId: 'X', streaks });
  const a1 = decideRevision({ reviseResult: BAD, original: ORIGINAL, attempt: 1, projectId: 'P1', pieceId: 'X', streaks });
  assert.equal(a0.action, 'regenerate');
  assert.equal(a1.action, 'regenerate');
  const blockDecision = decideRevision({ reviseResult: BAD, original: ORIGINAL, attempt: 2, projectId: 'P1', pieceId: 'X', streaks });
  assert.equal(blockDecision.action, 'block');
  assert.equal(blockDecision.reason, 'degenerate-revision');
  const task = { id: 't1' };
  const calls = [];
  recordRevisionBlock(task, blockDecision, (t, type, text) => calls.push({ t, type, text }));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].t, task);
  assert.equal(calls[0].type, 'blocked');
  const payload = JSON.parse(calls[0].text);
  assert.equal(payload.reason, 'degenerate-revision');
  assert.equal(payload.projectId, 'P1');
  assert.equal(payload.pieceId, 'X');
  assert.equal(payload.attempt, 2);
});

test('(c) non-degenerate on first try: apply, no retry, no streak', () => {
  const streaks = {};
  const d = decideRevision({ reviseResult: GOOD, original: ORIGINAL, attempt: 0, projectId: 'P1', pieceId: 'X', streaks });
  assert.equal(d.action, 'apply');
  assert.deepEqual(streaks, {});
});

test('(d) two projects: A blocked after repeated degenerate revisions, B still applies', () => {
  const streaks = {};
  decideRevision({ reviseResult: BAD, original: ORIGINAL, attempt: 0, projectId: 'A', pieceId: 'X', streaks });
  decideRevision({ reviseResult: BAD, original: ORIGINAL, attempt: 1, projectId: 'A', pieceId: 'X', streaks });
  const blockedA = decideRevision({ reviseResult: BAD, original: ORIGINAL, attempt: 2, projectId: 'A', pieceId: 'X', streaks });
  assert.equal(blockedA.action, 'block');
  const applyB = decideRevision({ reviseResult: GOOD, original: ORIGINAL, attempt: 0, projectId: 'B', pieceId: 'X', streaks });
  assert.equal(applyB.action, 'apply');
});

test('(e) short but non-degenerate revision applies on the first attempt, writes no block record', () => {
  const streaks = {};
  const d = decideRevision({ reviseResult: SHORT, original: ORIGINAL, attempt: 0, projectId: 'P1', pieceId: 'X', streaks });
  assert.equal(d.action, 'apply');
  assert.equal(MAX_REVISION_RETRIES, 2);
  assert.equal(BLOCK_REASON, 'degenerate-revision');
});
