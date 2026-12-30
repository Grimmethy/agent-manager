'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { checkPieceContract } = require('./piece-contract-check.js');

// SYNTHETIC fixture: HUB1086-01 raw text could not be retrieved (read_task: not found).
const CONTRADICTORY = [
  'SHARED CONTRACT (use exactly these names, do not invent others):',
  "checkPieceContract(pieceRawText) -> {verdict:'refused'} | null",
  'Use the timeoutMs option to bound the call.',
].join('\n');

const CONSISTENT = [
  'SHARED CONTRACT (use exactly these names, do not invent others):',
  "checkPieceContract(pieceRawText, strict) -> {verdict:'refused'} | null",
  'Use the strict flag to enable stricter matching.',
].join('\n');

const NO_CONTRACT = 'Use the timeoutMs option to bound the call.';

test('contradictory piece is refused with both sentences verbatim', () => {
  const result = checkPieceContract(CONTRADICTORY);
  assert.equal(result.verdict, 'refused');
  assert.equal(result.quotes.length, 2);
  assert.equal(result.quotes[0], "checkPieceContract(pieceRawText) -> {verdict:'refused'} | null");
  assert.equal(result.quotes[1], 'Use the timeoutMs option to bound the call.');
});

test('consistent piece returns null', () => {
  assert.equal(checkPieceContract(CONSISTENT), null);
});

test('piece with no contract block returns null', () => {
  assert.equal(checkPieceContract(NO_CONTRACT), null);
});

test('label-style sentence without an imperative verb does not trigger', () => {
  const piece = [
    'SHARED CONTRACT (use exactly these names, do not invent others):',
    "checkPieceContract(pieceRawText) -> {verdict:'refused'} | null",
    'blockedLabel: string field on the blocked record.',
  ].join('\n');
  assert.equal(checkPieceContract(piece), null);
});

test('text without a SHARED CONTRACT heading is never checked, even when it looks like a signature followed by an instruction', () => {
  assert.equal(checkPieceContract('indexPins(pinsResponse) -> Map\nUse the cloud field to decide.\n'), null);
});

test('a sentence that names a field the contract lacks but gives no instruction verb does not trigger', () => {
  const text = 'SHARED CONTRACT (use exactly these names):\nindexPins(pinsResponse) -> Map\n\nThe lane field is described in worker-status-helpers.js.\n';
  assert.equal(checkPieceContract(text), null);
  const withVerb = text.replace('is described in', 'is where to use it from');
  assert.notEqual(checkPieceContract(withVerb), null, 'the same sentence with an instruction verb does trigger');
});

// The REAL piece text of HUB1086-01-create-pure-pin-state-helper-module as it was filed (agent-manager queue, 2026-12-01): its contract lists signatures without a provider
// argument and its instruction tells the implementer to find the field that marks a cloud lane and use it. The lane and the reviewer each followed one half.
const HUB1086_01_REAL = "SHARED CONTRACT (use exactly these names, do not invent others):\nindexPins(pinsResponse) -> Map<laneId, {laneId, taskId, unit, pinnedAt, position}>; reads pinsResponse.pins, treating a missing or non-array value as empty. cardStateFor(lane, pinsByLane, refusal) -> {state, text} where state is 'off' | 'pinned-waiting' | 'pinned-working' | 'refusal'; a set refusal takes precedence, then a missing entry or position 'left' gives 'off'. refusalText(httpStatus, body) -> string, returning body.error when httpStatus is 409 and a generic message containing the status otherwise. Server endpoints (read only): POST /api/pin-task {taskId, laneId}; POST /api/unpin-task {laneId}; GET /api/pinned-lanes -> {pins:[{laneId, taskId, unit, pinnedAt, position}]}, position in waiting | working | left; refusal is HTTP 409 with {error}. DEFINED BY SUBTASK 0 (python/dashboard/static/js/worker-pin-state.js) for all three exports.\n\nCreate python/dashboard/static/js/worker-pin-state.js with no fetch, no DOM access (document, window), and no timers. Export exactly indexPins, cardStateFor, and refusalText as defined in the contract, using the guarded module.exports pattern from python/dashboard/static/js/worker-status-helpers.js. Before writing indexPins, check the shape that src/pinned-lane-cli.js status prints; if it is not {pins:[...]}, stop and report rather than guess. Read worker-status-helpers.js to find the lane field that marks a cloud lane and use it. Map position 'left' to 'off' and add a comment recording this mapping.\n\nTESTS FOR THIS PIECE (planned as a separate tests-only piece, \"Add tests for pin card state helpers\", and folded in here: write these tests in THIS piece, with the code they test):\nSHARED CONTRACT (use exactly these names, do not invent others):\nindexPins(pinsResponse) -> Map<laneId, {laneId, taskId, unit, pinnedAt, position}>; reads pinsResponse.pins, treating a missing or non-array value as empty. cardStateFor(lane, pinsByLane, refusal) -> {state, text} where state is 'off' | 'pinned-waiting' | 'pinned-working' | 'refusal'; a set refusal takes precedence, then a missing entry or position 'left' gives 'off'. refusalText(httpStatus, body) -> string, returning body.error when httpStatus is 409 and a generic message containing the status otherwise. Server endpoints (read only): POST /api/pin-task {taskId, laneId}; POST /api/unpin-task {laneId}; GET /api/pinned-lanes -> {pins:[{laneId, taskId, unit, pinnedAt, position}]}, position in waiting | working | left; refusal is HTTP 409 with {error}. DEFINED BY SUBTASK 0 (python/dashboard/static/js/worker-pin-state.js) for all three exports.\n\nCreate python/dashboard/static/js/worker-pin-state.test.js using the runner the repo already uses for JS helpers (likely node --test beside the module; confirm against worker-status-helpers.test.js first). Cover: an off cloud lane (no entry, or position 'left') returns 'off'; a pinned 'waiting' entry returns 'pinned-waiting'; a pinned 'working' entry returns 'pinned-working'; a 409 refusal with {error} shows the error text via refusalText and via cardStateFor with a refusal argument; a lane with no pin entry and an empty pinsByLane returns 'off'. Run the file and make sure it exits 0 without weakening any assertion. The test depends on worker-pin-state.js from the earlier subtask.\nFiles: python/dashboard/static/js/worker-pin-state.js, python/dashboard/static/js/worker-pin-state.test.js";

test('the real HUB1086-01 piece text is refused, and the quotes are the contract line and the cloud-field instruction verbatim', () => {
  const r = checkPieceContract(HUB1086_01_REAL);
  assert.equal(r.verdict, 'refused');
  assert.match(r.quotes[0], /^indexPins\(pinsResponse\)/);
  assert.equal(r.quotes[1], 'Read worker-status-helpers.js to find the lane field that marks a cloud lane and use it.');
  assert.equal(HUB1086_01_REAL.includes(r.quotes[1]), true);
});
