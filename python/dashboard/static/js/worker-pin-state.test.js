'use strict';

// worker-pin-state.js: pin card state and refusal text for the Workers tab pin control.
// Run: node --test python/dashboard/static/js/worker-pin-state.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { indexPins, cardStateFor, refusalText } = require('./worker-pin-state.js');

test('cardStateFor: an off cloud lane with no pin entry is off', () => {
  const lane = { laneId: 'cloud-1' };
  assert.equal(cardStateFor(lane, indexPins({ pins: [] })).state, 'off');
});

test('cardStateFor: a pin entry at position left is off', () => {
  const lane = { laneId: 'cloud-1' };
  const pins = indexPins({ pins: [{ laneId: 'cloud-1', taskId: 'T1', unit: 'u', pinnedAt: 1, position: 'left' }] });
  assert.equal(cardStateFor(lane, pins).state, 'off');
});

test('cardStateFor: a pinned waiting entry is pinned-waiting', () => {
  const lane = { laneId: 'cloud-1' };
  const pins = indexPins({ pins: [{ laneId: 'cloud-1', taskId: 'T1', unit: 'u', pinnedAt: 1, position: 'waiting' }] });
  assert.equal(cardStateFor(lane, pins).state, 'pinned-waiting');
});

test('cardStateFor: a pinned working entry is pinned-working', () => {
  const lane = { laneId: 'cloud-1' };
  const pins = indexPins({ pins: [{ laneId: 'cloud-1', taskId: 'T1', unit: 'u', pinnedAt: 1, position: 'working' }] });
  assert.equal(cardStateFor(lane, pins).state, 'pinned-working');
});

test('refusal: a 409 with {error} shows the error text via refusalText and via cardStateFor', () => {
  assert.equal(refusalText(409, { error: 'X' }), 'X');
  const lane = { laneId: 'cloud-1' };
  assert.deepEqual(cardStateFor(lane, indexPins({ pins: [] }), 'X'), { state: 'refusal', text: 'X' });
});

test('cardStateFor: a lane with no pin entry and an empty pinsByLane is off', () => {
  const lane = { laneId: 'cloud-2' };
  assert.equal(cardStateFor(lane, new Map()).state, 'off');
});
