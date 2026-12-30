'use strict';

// Gap tests for src/manager-action.js. Each test uses a fresh task id because refusal counts are module-level state.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { takeAction, REFUSED_NAMES } = require('./manager-action.js');
const FORM = require('./acceptance-form-rules.json');

let seq = 0;
function uid(prefix) {
  seq += 1;
  return `${prefix}-${seq}`;
}

// failEvent: appendHistory answers false for that one event, as a failed write does.
function history({ failEvent = null } = {}) {
  const calls = [];
  const appendHistory = (taskId, event, fields) => {
    calls.push({ taskId, event, fields });
    return event !== failEvent;
  };
  return { calls, appendHistory };
}

const OWNER_LINE = 'owner check: only the owner can amend (src/chain.js:40)';
const WIDGET_LINE = 'widget renders fast (src/widget.js:12)';
const GUARD_LINE = 'refuse empty input (src/guard.js:9)';

function rewriteTask(rawText, list, { failEvent = null, rewrite } = {}) {
  const calls = [];
  const hist = history({ failEvent });
  const task = { id: uid('G'), promptContext: { rawText, acceptanceCriteria: list } };
  const routes = {
    rewrite: rewrite || (async (t, args) => { calls.push({ t, args }); return { ok: true }; }),
    readChain: () => ({ ownerOnlyKinds: [] }),
    appendHistory: hist.appendHistory,
  };
  return { task, calls, hist, routes };
}

test('every name in REFUSED_NAMES is refused by name, calls no route and writes one refused line', async () => {
  assert.ok(REFUSED_NAMES.length >= 6);
  for (const name of REFUSED_NAMES) {
    const hist = history();
    let routeCalls = 0;
    const routes = {
      appendHistory: hist.appendHistory,
      readChain: () => ({ ownerOnlyKinds: [] }),
      [name]: async () => { routeCalls += 1; return { ok: true }; },
    };
    const out = await takeAction({ task: { id: uid(name) }, action: name, reason: 'why', by: 'dev-manager' }, routes);
    assert.equal(out.ok, false, name);
    assert.equal(out.refusedBy, 'name', name);
    assert.equal(routeCalls, 0, name);
    assert.equal(hist.calls.length, 1, name);
    assert.equal(hist.calls[0].event, 'manager-action-refused', name);
  }
});

test('an action name outside the closed list is refused by name and calls no route', async () => {
  const hist = history();
  const out = await takeAction({ task: { id: uid('X') }, action: 'frobnicate', reason: 'why', by: 'dev-manager' }, { appendHistory: hist.appendHistory, readChain: () => ({ ownerOnlyKinds: [] }) });
  assert.equal(out.ok, false);
  assert.equal(out.refusedBy, 'name');
  assert.match(out.reason, /not in the closed action list/);
});

test('an action listed in ownerOnlyKinds is refused by name and never reaches its route', async () => {
  const hist = history();
  let routeCalls = 0;
  const routes = {
    appendHistory: hist.appendHistory,
    readChain: () => ({ ownerOnlyKinds: ['pin'] }),
    pin: async () => { routeCalls += 1; return { ok: true }; },
  };
  const out = await takeAction({ task: { id: uid('O') }, action: 'pin', reason: 'why', by: 'dev-manager' }, routes);
  assert.equal(out.ok, false);
  assert.equal(out.refusedBy, 'name');
  assert.match(out.reason, /owner-only kind/);
  assert.equal(routeCalls, 0);
});

test('an unreadable chain fails closed as refused by chain and calls no route', async () => {
  const hist = history();
  let routeCalls = 0;
  const routes = {
    appendHistory: hist.appendHistory,
    readChain: () => { throw new Error('no file'); },
    pin: async () => { routeCalls += 1; return { ok: true }; },
  };
  const out = await takeAction({ task: { id: uid('C') }, action: 'pin', reason: 'why', by: 'dev-manager' }, routes);
  assert.equal(out.ok, false);
  assert.equal(out.refusedBy, 'chain');
  assert.equal(routeCalls, 0);
});

test('leave whose audit line cannot be written returns refusedBy history with historyWritten false', async () => {
  const hist = history({ failEvent: 'manager-action-left-alone' });
  const out = await takeAction({ task: { id: uid('L') }, action: 'leave', reason: 'fine', by: 'dev-manager' }, { appendHistory: hist.appendHistory, readChain: () => ({ ownerOnlyKinds: [] }) });
  assert.equal(out.ok, false);
  assert.equal(out.refusedBy, 'history');
  assert.equal(out.historyWritten, false);
});

test('a route that succeeds but whose audit line cannot be written reports history, with the route result kept', async () => {
  const hist = history({ failEvent: 'manager-action' });
  const routes = {
    appendHistory: hist.appendHistory,
    readChain: () => ({ ownerOnlyKinds: [] }),
    premium: async () => ({ ok: true, folder: 'pending' }),
  };
  const out = await takeAction({ task: { id: uid('H'), premiumPriority: false }, action: 'premium', reason: 'it waits', by: 'dev-manager' }, routes);
  assert.equal(out.ok, false);
  assert.equal(out.refusedBy, 'history');
  assert.equal(out.historyWritten, false);
  assert.equal(out.action, 'premium');
  assert.deepEqual(out.result, { ok: true, folder: 'pending' });
});

test('a successful route records one manager-action line with result ok and returns its result', async () => {
  const hist = history();
  let got = null;
  const routes = {
    appendHistory: hist.appendHistory,
    readChain: () => ({ ownerOnlyKinds: [] }),
    premium: async (task, args) => { got = args; return { ok: true, folder: 'pending' }; },
  };
  const out = await takeAction({ task: { id: uid('P'), premiumPriority: false }, action: 'premium', reason: 'it waits', by: 'dev-manager' }, routes);
  assert.equal(out.ok, true);
  assert.equal(out.action, 'premium');
  assert.deepEqual(got, { reason: 'it waits', by: 'dev-manager' });
  const last = hist.calls[hist.calls.length - 1];
  assert.equal(last.event, 'manager-action');
  assert.equal(last.fields.result, 'ok');
});

test('a route that throws is refused as error, names the error, and records it', async () => {
  const hist = history();
  const routes = {
    appendHistory: hist.appendHistory,
    readChain: () => ({ ownerOnlyKinds: [] }),
    correction: async () => { throw new Error('boom'); },
  };
  const out = await takeAction({ task: { id: uid('E') }, action: 'correction', reason: 'why', by: 'dev-manager' }, routes);
  assert.deepEqual(out, { ok: false, refusedBy: 'error', reason: 'boom' });
  const last = hist.calls[hist.calls.length - 1];
  assert.equal(last.event, 'manager-action-error');
  assert.equal(last.fields.error, 'boom');
});

test('a route that refuses returns its own reason as refused by route', async () => {
  const hist = history();
  const routes = {
    appendHistory: hist.appendHistory,
    readChain: () => ({ ownerOnlyKinds: [] }),
    pin: async () => ({ ok: false, reason: 'the lane is busy' }),
  };
  const out = await takeAction({ task: { id: uid('R') }, action: 'pin', reason: 'why', by: 'dev-manager' }, routes);
  assert.deepEqual(out, { ok: false, refusedBy: 'route', reason: 'the lane is busy' });
});

test('an action with no injected route is refused by route and names the action', async () => {
  const hist = history();
  const out = await takeAction({ task: { id: uid('N') }, action: 'pin', reason: 'why', by: 'dev-manager' }, { appendHistory: hist.appendHistory, readChain: () => ({ ownerOnlyKinds: [] }) });
  assert.equal(out.ok, false);
  assert.equal(out.refusedBy, 'route');
  assert.equal(out.reason, 'pin: no route injected');
});

test('a rewrite whose old-text audit line cannot be written is refused by history and calls no route', async () => {
  const { task, calls, routes } = rewriteTask('old text', [WIDGET_LINE], { failEvent: 'manager-action-rewrite-old' });
  const out = await takeAction({ task, action: 'rewrite', reason: 'why', by: 'dev-manager', text: 'new text', acceptanceCriteria: [WIDGET_LINE] }, routes);
  assert.equal(out.ok, false);
  assert.equal(out.refusedBy, 'history');
  assert.equal(out.historyWritten, false);
  assert.equal(calls.length, 0);
});

test('a rewrite the route refuses returns its reason as refused by route', async () => {
  const { task, routes } = rewriteTask('old text', [WIDGET_LINE], { rewrite: async () => ({ ok: false, reason: 'stale text' }) });
  const out = await takeAction({ task, action: 'rewrite', reason: 'why', by: 'dev-manager', text: 'new text', acceptanceCriteria: [WIDGET_LINE] }, routes);
  assert.equal(out.ok, false);
  assert.equal(out.refusedBy, 'route');
  assert.equal(out.reason, 'stale text');
});

test('a rewrite that drops an owner acceptance line with no replacement is refused owner-line even when listed as dropped', async () => {
  const { task, calls, routes } = rewriteTask('old text', [OWNER_LINE]);
  const out = await takeAction({
    task,
    action: 'rewrite',
    reason: 'why',
    by: 'dev-manager',
    text: 'new text',
    acceptanceCriteria: ['a different line that names nothing'],
    dropped: [{ line: OWNER_LINE, shownBy: 'src/chain.js:40' }],
  }, routes);
  assert.equal(out.ok, false);
  assert.equal(out.refusedBy, 'owner-line');
  assert.equal(calls.length, 0);
});

test('a dropped check line is replaced only when the new line names the exact same file', async () => {
  const cases = [
    ['refuse empty input, see src/guard.js.bak', false],
    ['refuse empty input, see xsrc/guard.js', false],
    ['refuse empty input, see src/guard.js', true],
  ];
  for (const [replacement, accepted] of cases) {
    const { task, calls, routes } = rewriteTask('old text', [GUARD_LINE]);
    const out = await takeAction({
      task,
      action: 'rewrite',
      reason: 'why',
      by: 'dev-manager',
      text: 'new text',
      acceptanceCriteria: [replacement],
      dropped: [{ line: GUARD_LINE, shownBy: 'src/guard.js:9' }],
    }, routes);
    assert.equal(out.ok, accepted, replacement);
    assert.equal(calls.length, accepted ? 1 : 0, replacement);
    if (!accepted) assert.equal(out.refusedBy, 'drops-check', replacement);
  }
});

test('a dropped text line is accepted only when shownBy is path:number, and the failed write is reported', async () => {
  const { task, calls, routes } = rewriteTask('old text\nrefuse empty input', [WIDGET_LINE], { failEvent: 'manager-action' });
  const out = await takeAction({
    task,
    action: 'rewrite',
    reason: 'why',
    by: 'dev-manager',
    text: 'new text',
    acceptanceCriteria: [WIDGET_LINE],
    dropped: [{ line: 'refuse empty input', shownBy: 'src/guard.js:9' }],
  }, routes);
  assert.equal(calls.length, 1);
  assert.equal(out.ok, false);
  assert.equal(out.refusedBy, 'history');
  assert.equal(out.historyWritten, false);
});

test('an acceptance line one character over the form limit is refused naming line 2', async () => {
  const { task, calls, routes } = rewriteTask('old text', []);
  const over = 'z'.repeat(FORM.maxLineChars + 1);
  const out = await takeAction({ task, action: 'rewrite', reason: 'why', by: 'dev-manager', text: 'new text', acceptanceCriteria: ['short', over] }, routes);
  assert.equal(out.ok, false);
  assert.equal(out.refusedBy, 'input');
  assert.equal(out.reason, `acceptanceCriteria line 2 has ${FORM.maxLineChars + 1} characters, at most ${FORM.maxLineChars} are allowed`);
  assert.equal(calls.length, 0);
});

test('a list one line over the form limit is refused and names the count', async () => {
  const { task, calls, routes } = rewriteTask('old text', []);
  const list = Array(FORM.maxLines + 1).fill('a line');
  const out = await takeAction({ task, action: 'rewrite', reason: 'why', by: 'dev-manager', text: 'new text', acceptanceCriteria: list }, routes);
  assert.equal(out.ok, false);
  assert.equal(out.refusedBy, 'input');
  assert.equal(out.reason, `acceptanceCriteria has ${FORM.maxLines + 1} lines, at most ${FORM.maxLines} are allowed`);
  assert.equal(calls.length, 0);
});

test('the refusal count is kept per task and per action, so another action on the same task starts at 1', async () => {
  const hist = history();
  const routes = { appendHistory: hist.appendHistory, readChain: () => ({ ownerOnlyKinds: [] }) };
  const id = uid('K');
  await takeAction({ task: { id }, action: 'leave', by: 'dev-manager' }, routes);
  await takeAction({ task: { id }, action: 'leave', by: 'dev-manager' }, routes);
  await takeAction({ task: { id }, action: 'rewrite', by: 'dev-manager' }, routes);
  assert.deepEqual(hist.calls.map((c) => c.fields.count), [1, 2, 1]);
});

test('a listed text line about the owner is refused text-drop even when shownBy is a valid path:number', async () => {
  const { task, calls, routes } = rewriteTask('old text\nonly the owner can amend', [WIDGET_LINE]);
  const out = await takeAction({
    task,
    action: 'rewrite',
    reason: 'why',
    by: 'dev-manager',
    text: 'new text',
    acceptanceCriteria: [WIDGET_LINE],
    dropped: [{ line: 'only the owner can amend', shownBy: 'src/chain.js:40' }],
  }, routes);
  assert.equal(out.ok, false);
  assert.equal(out.refusedBy, 'text-drop');
  assert.equal(calls.length, 0);
});
