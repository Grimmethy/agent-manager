'use strict';

// The viz iframe resize helper: a cross-origin frame is skipped without throwing; a same-origin frame is resized.
// Fakes only: no network, no real frame.
// Run: node --test python/dashboard/static/js/viz-frame-resize.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { resizeVizFrame } = require('./viz-frame-resize.js');

function securityError() {
  const e = new Error("Failed to read a named property 'network' from 'Window': Blocked a frame with origin from accessing a cross-origin frame.");
  e.name = 'SecurityError';
  return e;
}

test('cross-origin frame: reading network throws SecurityError -> no throw, returns false', () => {
  const iframe = {
    contentWindow: { get network() { throw securityError(); } },
    getBoundingClientRect: () => ({ width: 375, height: 500 }),
  };
  let result;
  assert.doesNotThrow(() => { result = resizeVizFrame(iframe); });
  assert.equal(result, false);
});

test('null iframe -> no throw, returns false', () => {
  let result;
  assert.doesNotThrow(() => { result = resizeVizFrame(null); });
  assert.equal(result, false);
});

test('same-origin frame: setSize gets px strings, redraw called once, returns true', () => {
  const sizes = [];
  let redraws = 0;
  const iframe = {
    contentWindow: { network: {
      setSize: (w, h) => sizes.push([w, h]),
      redraw: () => { redraws += 1; },
    } },
    getBoundingClientRect: () => ({ width: 375, height: 500 }),
  };
  assert.equal(resizeVizFrame(iframe), true);
  assert.deepEqual(sizes, [['375px', '500px']]);
  assert.equal(redraws, 1);
});

test('frame whose window has no network object yet: returns false, does not resize', () => {
  let rectReads = 0;
  const iframe = {
    contentWindow: {},
    getBoundingClientRect: () => { rectReads += 1; return { width: 375, height: 500 }; },
  };
  let result;
  assert.doesNotThrow(() => { result = resizeVizFrame(iframe); });
  assert.equal(result, false);
  // The guard returns before the box is read, so nothing is resized or redrawn.
  assert.equal(rectReads, 0);
});

test('frame with null contentWindow: returns false, does not throw, does not resize', () => {
  let rectReads = 0;
  const iframe = {
    contentWindow: null,
    getBoundingClientRect: () => { rectReads += 1; return { width: 375, height: 500 }; },
  };
  let result;
  assert.doesNotThrow(() => { result = resizeVizFrame(iframe); });
  assert.equal(result, false);
  assert.equal(rectReads, 0);
});
