'use strict';
// grounding-correction.js: one correction attempt before an ungrounded draft is blocked. Model is always a stub.
// Run: node --test src/lib/grounding-correction.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { ungroundedNames, buildGroundingCorrectionPrompt, attemptGroundingCorrection } = require('./grounding-correction.js');

const V = { verdict: 'ungrounded', reason: 'the draft cites `mock.timers`, but ...', ungrounded: [
  { kind: 'import', detail: 'the draft cites `mock.timers`, but neither that path nor its final segment (`timers`) appears' },
  { kind: 'import', detail: 'the draft cites `unittest.skip`, but neither that path nor its final segment (`skip`) appears' },
] };

test('ungroundedNames takes the cited name of each finding, not the final-segment hint, and falls back to the reason', () => {
  assert.deepEqual(ungroundedNames(V), ['mock.timers', 'unittest.skip']);
  assert.deepEqual(ungroundedNames({ verdict: 'ungrounded', reason: 'claims `a` but real code shows `b`', ungrounded: [] }), ['a', 'b']);
  assert.deepEqual(ungroundedNames({ verdict: 'ungrounded' }), []);
});

test('the correction prompt lists every ungrounded name and asks to remove or ground them', () => {
  const p = buildGroundingCorrectionPrompt('DRAFT TEXT', ['mock.timers', 'unittest.skip'], 'r');
  assert.match(p, /- `mock\.timers`/);
  assert.match(p, /- `unittest\.skip`/);
  assert.match(p, /REMOVE .* or GROUND/);
  assert.match(p, /DRAFT TEXT/);
});

test('a revision that passes the recheck is returned with the passing verdict; the model is called exactly once', async () => {
  let calls = 0; let seen;
  const r = await attemptGroundingCorrection('old', V, {
    callModel: async (prompt) => { calls++; seen = prompt; return { response: 'new draft', degenerate: null }; },
    recheck: async (t) => { assert.equal(t, 'new draft'); return { verdict: 'ok' }; },
  });
  assert.equal(calls, 1);
  assert.match(seen, /mock\.timers/);
  assert.equal(r.revised, 'new draft');
  assert.equal(r.verdict.verdict, 'ok');
});

test('a still-ungrounded revision returns the recheck verdict (the single block message), no second model call', async () => {
  let calls = 0;
  const again = { verdict: 'ungrounded', reason: 'the draft cites `mock.timers` again' };
  const r = await attemptGroundingCorrection('old', V, {
    callModel: async () => { calls++; return { response: 'still cites mock.timers', degenerate: null }; },
    recheck: async () => again,
  });
  assert.equal(calls, 1);
  assert.equal(r.verdict, again);
});

test('an empty, degenerate, wrong-shape or throwing correction leaves the original verdict and no revision', async () => {
  const recheck = async () => { throw new Error('recheck must not run'); };
  for (const callModel of [
    async () => ({ response: '  ', degenerate: null }),
    async () => ({ response: 'x', degenerate: 'loop' }),
    async () => { throw new Error('model down'); },
  ]) {
    const r = await attemptGroundingCorrection('old', V, { callModel, recheck });
    assert.equal(r.revised, null);
    assert.equal(r.verdict, V);
  }
  const shape = await attemptGroundingCorrection('old', V, { callModel: async () => ({ response: 'prose' }), recheck, keepsShape: () => false });
  assert.equal(shape.revised, null);
});

test('a verdict with no names to quote makes no model call', async () => {
  const v = { verdict: 'ungrounded', reason: 'unclear' };
  const r = await attemptGroundingCorrection('old', v, { callModel: async () => { throw new Error('no call'); }, recheck: async () => ({}) });
  assert.equal(r.verdict, v);
});
