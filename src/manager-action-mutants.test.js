'use strict';

// Mutant-killing tests for src/manager-action.js. Each test uses a fresh task id because refusal counts are module-level state.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { takeAction } = require('./manager-action.js');

let seq = 0;
function uid(prefix) {
  seq += 1;
  return `${prefix}-m${seq}`;
}

function history() {
  const calls = [];
  const appendHistory = (taskId, event, fields) => {
    calls.push({ taskId, event, fields });
    return true;
  };
  return { calls, appendHistory };
}

// The premium guard: a task already premium is refused, names leave, and no premium route runs.
test('premium on a task with premiumPriority true is refused premium-already-set and calls no route', async () => {
  const hist = history();
  let routeCalls = 0;
  const routes = {
    appendHistory: hist.appendHistory,
    readChain: () => ({ ownerOnlyKinds: [] }),
    premium: async () => { routeCalls += 1; return { ok: true }; },
  };
  const out = await takeAction({ task: { id: uid('PG'), premiumPriority: true }, action: 'premium', reason: 'why', by: 'dev-manager' }, routes);
  assert.deepEqual(out, { ok: false, refusedBy: 'premium-already-set', reason: 'premium is already set: use leave with a reason' });
  assert.equal(routeCalls, 0);
  assert.equal(hist.calls.length, 1);
  assert.equal(hist.calls[0].event, 'manager-action-refused');
  assert.equal(hist.calls[0].fields.count, 1);
});

// The input check: a missing reason or by is refused before any route runs, and only the refused line is written.
test('a missing reason or a missing by is refused as input, calls no route, and writes only the refused line', async () => {
  const cases = [
    { reason: '', by: 'dev-manager' },
    { reason: 'why', by: '' },
    { by: 'dev-manager' },
  ];
  for (const args of cases) {
    const hist = history();
    let routeCalls = 0;
    const routes = {
      appendHistory: hist.appendHistory,
      readChain: () => ({ ownerOnlyKinds: [] }),
      pin: async () => { routeCalls += 1; return { ok: true }; },
    };
    const out = await takeAction({ task: { id: uid('IN') }, action: 'pin', ...args }, routes);
    assert.deepEqual(out, { ok: false, refusedBy: 'input', reason: 'reason and by are required' });
    assert.equal(routeCalls, 0);
    assert.equal(hist.calls.length, 1);
    assert.equal(hist.calls[0].event, 'manager-action-refused');
    assert.equal(hist.calls[0].fields.refusedBy, 'input');
  }
});

// The leave path: succeeds with no route call and writes exactly one left-alone line with the exact fields.
test('leave succeeds, calls no route, and writes one manager-action-left-alone line with exact fields', async () => {
  const hist = history();
  let routeCalls = 0;
  const routes = {
    appendHistory: hist.appendHistory,
    readChain: () => ({ ownerOnlyKinds: [] }),
    leave: async () => { routeCalls += 1; return { ok: true }; },
  };
  const out = await takeAction({ task: { id: uid('LV'), premiumPriority: false }, action: 'leave', reason: 'it is fine', by: 'dev-manager' }, routes);
  assert.deepEqual(out, { ok: true, action: 'leave', result: { reason: 'it is fine' } });
  assert.equal(routeCalls, 0);
  assert.equal(hist.calls.length, 1);
  assert.equal(hist.calls[0].event, 'manager-action-left-alone');
  assert.deepEqual(hist.calls[0].fields, { action: 'leave', reason: 'it is fine', by: 'dev-manager', result: 'left-alone' });
});

// The success audit: the last line is manager-action with exactly action, reason, by and result ok.
test('a successful route writes a manager-action line with exactly action, reason, by and result ok', async () => {
  const hist = history();
  const routes = {
    appendHistory: hist.appendHistory,
    readChain: () => ({ ownerOnlyKinds: [] }),
    pin: async () => ({ ok: true, lane: 'a' }),
  };
  const out = await takeAction({ task: { id: uid('AU') }, action: 'pin', reason: 'keep it', by: 'dev-manager' }, routes);
  assert.deepEqual(out, { ok: true, action: 'pin', result: { ok: true, lane: 'a' } });
  assert.equal(hist.calls.length, 1);
  assert.equal(hist.calls[0].event, 'manager-action');
  assert.deepEqual(hist.calls[0].fields, { action: 'pin', reason: 'keep it', by: 'dev-manager', result: 'ok' });
});
