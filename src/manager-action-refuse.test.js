'use strict';

// Gap tests for src/manager-action.js that src/manager-action.gaps.test.js does not cover.
// Refusal counts are module-level state, so every case uses a fresh task id.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { takeAction } = require('./manager-action.js');

let seq = 0;
function uid(prefix) {
  seq += 1;
  return `${prefix}-r${seq}`;
}

function history() {
  const calls = [];
  const appendHistory = (taskId, event, fields) => {
    calls.push({ taskId, event, fields });
    return true;
  };
  return { calls, appendHistory };
}

function routesWith(hist, extra = {}) {
  return { appendHistory: hist.appendHistory, readChain: () => ({ ownerOnlyKinds: [] }), ...extra };
}

// A premium request on a task that is already premium must be refused, name leave, and call no route.
test('premium on a task already premium is refused by premium-already-set, names leave, and calls no route', async () => {
  const hist = history();
  let routeCalls = 0;
  const routes = routesWith(hist, { premium: async () => { routeCalls += 1; return { ok: true }; } });
  const out = await takeAction({ task: { id: uid('PA'), premiumPriority: true }, action: 'premium', reason: 'why', by: 'dev-manager' }, routes);
  assert.deepEqual(out, { ok: false, refusedBy: 'premium-already-set', reason: 'premium is already set: use leave with a reason' });
  assert.equal(routeCalls, 0);
  assert.equal(hist.calls.length, 1);
  assert.equal(hist.calls[0].event, 'manager-action-refused');
  assert.equal(hist.calls[0].fields.count, 1);
});

// Missing reason or by is refused as input before any route runs; the only write is the refused line.
test('a missing reason or by is refused as input, writes only the refused line, and calls no route', async () => {
  for (const args of [{ reason: '', by: 'dev-manager' }, { reason: 'why', by: '' }]) {
    const hist = history();
    let routeCalls = 0;
    const routes = routesWith(hist, { pin: async () => { routeCalls += 1; return { ok: true }; } });
    const out = await takeAction({ task: { id: uid('IN') }, action: 'pin', ...args }, routes);
    assert.equal(out.ok, false);
    assert.equal(out.refusedBy, 'input');
    assert.equal(out.reason, 'reason and by are required');
    assert.equal(routeCalls, 0);
    assert.equal(hist.calls.length, 1);
    assert.equal(hist.calls[0].event, 'manager-action-refused');
  }
});

// leave succeeds without any route, and writes exactly one left-alone line carrying the action, reason and by.
test('leave succeeds with no route call and writes one left-alone line with action, reason and by', async () => {
  const hist = history();
  let routeCalls = 0;
  const routes = routesWith(hist, { leave: async () => { routeCalls += 1; return { ok: true }; } });
  const out = await takeAction({ task: { id: uid('LV') }, action: 'leave', reason: 'it is fine', by: 'dev-manager' }, routes);
  assert.deepEqual(out, { ok: true, action: 'leave', result: { reason: 'it is fine' } });
  assert.equal(routeCalls, 0);
  assert.equal(hist.calls.length, 1);
  assert.equal(hist.calls[0].event, 'manager-action-left-alone');
  assert.equal(hist.calls[0].fields.result, 'left-alone');
  assert.equal(hist.calls[0].fields.action, 'leave');
  assert.equal(hist.calls[0].fields.reason, 'it is fine');
  assert.equal(hist.calls[0].fields.by, 'dev-manager');
});

// A successful route's audit line names the action, the reason and who did it.
test('the success audit line carries the action, reason and by alongside result ok', async () => {
  const hist = history();
  const routes = routesWith(hist, { pin: async () => ({ ok: true, lane: 'a' }) });
  const out = await takeAction({ task: { id: uid('AU') }, action: 'pin', reason: 'keep it', by: 'dev-manager' }, routes);
  assert.deepEqual(out, { ok: true, action: 'pin', result: { ok: true, lane: 'a' } });
  const last = hist.calls[hist.calls.length - 1];
  assert.equal(last.event, 'manager-action');
  assert.deepEqual(last.fields, { action: 'pin', reason: 'keep it', by: 'dev-manager', result: 'ok' });
});

// A rewrite that drops a check-word text line with no dropped listing at all is refused text-drop and calls no route.
test('a rewrite that drops a check-word text line with no dropped listing is refused text-drop', async () => {
  const hist = history();
  let routeCalls = 0;
  const task = { id: uid('RW'), promptContext: { rawText: 'old text\nverify the guard runs first', acceptanceCriteria: [] } };
  const routes = routesWith(hist, { rewrite: async () => { routeCalls += 1; return { ok: true }; } });
  const out = await takeAction({
    task, action: 'rewrite', reason: 'why', by: 'dev-manager', text: 'new text', acceptanceCriteria: ['widget renders fast (src/widget.js:12)'],
  }, routes);
  assert.equal(out.ok, false);
  assert.equal(out.refusedBy, 'text-drop');
  assert.equal(out.reason, 'text-drop: "verify the guard runs first"');
  assert.equal(routeCalls, 0);
});
