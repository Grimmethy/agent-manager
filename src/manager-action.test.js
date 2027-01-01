'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { takeAction } = require('./manager-action.js');
const { actionRoutes } = require('./manager-action-routes.js');

function fakeHistory() {
  const calls = [];
  const appendHistory = (taskId, event, fields) => {
    calls.push({ taskId, event, fields });
    return true;
  };
  return { calls, appendHistory };
}

test('a movedOn route result comes back unchanged, with folder and text', async () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manager-action-test-'));
  try {
    let requests = 0;
    const hist = fakeHistory();
    const routes = actionRoutes({
      text: 'fix it',
      project: '/repo',
      pipelineDir,
      find: () => ({ state: 'pending', data: {} }),
      request: async () => {
        requests += 1;
        return { status: 200, json: {} };
      },
    });
    const out = await takeAction(
      { task: { id: 'T1' }, action: 'correction', reason: 'the cause is fixed', by: 'dev-manager' },
      { ...routes, readChain: () => ({ ownerOnlyKinds: [] }), appendHistory: hist.appendHistory },
    );
    assert.deepEqual(out, { ok: false, movedOn: true, folder: 'pending', reason: 'the task is now in pending', text: 'fix it' });
    assert.equal(requests, 0);
    assert.equal(hist.calls.length, 0);
  } finally {
    fs.rmSync(pipelineDir, { recursive: true, force: true });
  }
});

test('an HTTP 409 refusal comes back as a refusal with its reason', async () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manager-action-test-'));
  try {
    let requests = 0;
    const hist = fakeHistory();
    const routes = actionRoutes({
      text: 'fix it',
      project: '/repo',
      pipelineDir,
      find: () => ({ state: 'blocked', data: {} }),
      request: async () => {
        requests += 1;
        return { status: 409, json: { error: 'task already requeued' } };
      },
    });
    const out = await takeAction(
      { task: { id: 'T2' }, action: 'correction', reason: 'the cause is fixed', by: 'dev-manager' },
      { ...routes, readChain: () => ({ ownerOnlyKinds: [] }), appendHistory: hist.appendHistory },
    );
    assert.deepEqual(out, { ok: false, refusedBy: 'route', reason: 'task already requeued' });
    assert.equal(requests, 1);
    assert.equal(hist.calls.length, 1);
    assert.equal(hist.calls[0].event, 'manager-action-refused');
    assert.equal(hist.calls[0].fields.refusal, 'task already requeued');
  } finally {
    fs.rmSync(pipelineDir, { recursive: true, force: true });
  }
});

test('leave with a reason writes one left-alone line, calls no route and leaves the task unchanged', async () => {
  const task = { id: 'T3', premiumPriority: false };
  const before = JSON.stringify(task);
  const hist = fakeHistory();
  let routeCalls = 0;
  const routes = {
    appendHistory: hist.appendHistory,
    readChain: () => ({ ownerOnlyKinds: [] }),
    pin: async () => { routeCalls += 1; return { ok: true }; },
  };
  const out = await takeAction({ task, action: 'leave', reason: 'the lane is working on it', by: 'dev-manager' }, routes);
  assert.equal(out.ok, true);
  assert.equal(out.action, 'leave');
  assert.equal(routeCalls, 0);
  assert.equal(hist.calls.length, 1);
  assert.equal(hist.calls[0].event, 'manager-action-left-alone');
  assert.equal(hist.calls[0].fields.reason, 'the lane is working on it');
  assert.equal(JSON.stringify(task), before);
});

test('leave without a reason is refused as input', async () => {
  const hist = fakeHistory();
  const out = await takeAction({ task: { id: 'T4' }, action: 'leave', by: 'dev-manager' }, { appendHistory: hist.appendHistory, readChain: () => ({ ownerOnlyKinds: [] }) });
  assert.equal(out.ok, false);
  assert.equal(out.refusedBy, 'input');
  assert.equal(hist.calls.length, 1);
  assert.equal(hist.calls[0].event, 'manager-action-refused');
});

test('premium on a premium task is refused, names leave, and calls no route', async () => {
  const hist = fakeHistory();
  let routeCalls = 0;
  const routes = {
    appendHistory: hist.appendHistory,
    readChain: () => ({ ownerOnlyKinds: [] }),
    premium: async () => { routeCalls += 1; return { ok: true }; },
  };
  const out = await takeAction({ task: { id: 'T5', premiumPriority: true }, action: 'premium', reason: 'r', by: 'dev-manager' }, routes);
  assert.equal(out.ok, false);
  assert.equal(out.refusedBy, 'premium-already-set');
  assert.match(out.reason, /leave/);
  assert.equal(routeCalls, 0);
});

function rewriteFixture() {
  const calls = [];
  const hist = fakeHistory();
  const task = {
    id: 'R1',
    promptContext: {
      rawText: 'old text',
      acceptanceCriteria: ['widget renders fast (src/widget.js:12)', 'owner check: only the owner can amend (src/chain.js:40)'],
    },
  };
  const routes = {
    rewrite: async (t, args) => { calls.push({ t, args }); return { ok: true }; },
    readChain: () => ({ ownerOnlyKinds: [] }),
    appendHistory: hist.appendHistory,
  };
  return { task, calls, hist, routes };
}

// A task whose old text and old list are given by the test.
function rewriteTask(rawText, list) {
  const calls = [];
  const hist = fakeHistory();
  const task = { id: 'R2', promptContext: { rawText, acceptanceCriteria: list } };
  const routes = {
    rewrite: async (t, args) => { calls.push({ t, args }); return { ok: true }; },
    readChain: () => ({ ownerOnlyKinds: [] }),
    appendHistory: hist.appendHistory,
  };
  return { task, calls, hist, routes };
}

const OWNER_LINE = 'owner check: only the owner can amend (src/chain.js:40)';
const WIDGET_LINE = 'widget renders fast (src/widget.js:12)';
const GUARD_LINE = 'refuse empty input (src/guard.js:9)';

test('rewrite with a dropped entry for each missing line calls the route once with the new text and list', async () => {
  const { task, calls, routes } = rewriteFixture();
  const newList = [OWNER_LINE];
  const out = await takeAction({ task, action: 'rewrite', reason: 'the plan changed', by: 'dev-manager', text: 'new text', acceptanceCriteria: newList, dropped: [{ line: WIDGET_LINE, shownBy: 'src/widget.js:12' }] }, routes);
  assert.equal(out.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args.rawText, 'new text');
  assert.deepEqual(calls[0].args.acceptanceCriteria, newList);
  assert.equal('dropped' in calls[0].args, false);
});

test('rewrite with a missing old line that has no dropped entry is refused unlisted-drop and calls no route', async () => {
  const { task, calls, routes } = rewriteFixture();
  const out = await takeAction({ task, action: 'rewrite', reason: 'the plan changed', by: 'dev-manager', text: 'new text', acceptanceCriteria: [OWNER_LINE] }, routes);
  assert.equal(out.ok, false);
  assert.equal(out.refusedBy, 'unlisted-drop');
  assert.equal(calls.length, 0);
});

test('rewrite with a shownBy that is not path:number is refused unlisted-drop and calls no route', async () => {
  for (const shownBy of ['src/widget.js', 'src/widget.js:abc']) {
    const { task, calls, routes } = rewriteFixture();
    const out = await takeAction({ task, action: 'rewrite', reason: 'the plan changed', by: 'dev-manager', text: 'new text', acceptanceCriteria: [OWNER_LINE], dropped: [{ line: WIDGET_LINE, shownBy }] }, routes);
    assert.equal(out.ok, false);
    assert.equal(out.refusedBy, 'unlisted-drop');
    assert.equal(calls.length, 0);
  }
});

test('rewrite dropping a check line with no same-file replacement is refused drops-check and calls no route', async () => {
  const { task, calls, routes } = rewriteTask('old text', [WIDGET_LINE, GUARD_LINE]);
  const out = await takeAction({
    task,
    action: 'rewrite',
    reason: 'the plan changed',
    by: 'dev-manager',
    text: 'new text',
    acceptanceCriteria: [WIDGET_LINE],
    dropped: [{ line: GUARD_LINE, shownBy: 'src/guard.js:9' }],
  }, routes);
  assert.equal(out.ok, false);
  assert.equal(out.refusedBy, 'drops-check');
  assert.equal(calls.length, 0);
});

test('rewrite of a check line reworded to name the same file is accepted even when its line number moved', async () => {
  const { task, calls, routes } = rewriteTask('old text', [WIDGET_LINE, GUARD_LINE]);
  const newList = [WIDGET_LINE, 'refuse empty input, enforced in src/guard.js'];
  const out = await takeAction({
    task,
    action: 'rewrite',
    reason: 'the plan changed',
    by: 'dev-manager',
    text: 'new text',
    acceptanceCriteria: newList,
    dropped: [{ line: GUARD_LINE, shownBy: 'src/guard.js:9' }],
  }, routes);
  assert.equal(out.ok, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args.acceptanceCriteria, newList);
});

test('an owner acceptance line reworded to name the same file is refused owner-line and calls no route', async () => {
  const { task, calls, routes } = rewriteFixture();
  const out = await takeAction({
    task,
    action: 'rewrite',
    reason: 'the plan changed',
    by: 'dev-manager',
    text: 'new text',
    acceptanceCriteria: ['only the owner can amend, enforced in src/chain.js'],
    dropped: [{ line: OWNER_LINE, shownBy: 'src/chain.js:40' }],
  }, routes);
  assert.equal(out.ok, false);
  assert.equal(out.refusedBy, 'owner-line');
  assert.equal(calls.length, 0);
});

test('a rewrite whose text loses an owner line is refused text-drop and calls no route', async () => {
  const { task, calls, routes } = rewriteTask('old text\nonly the owner can amend', [WIDGET_LINE]);
  const out = await takeAction({
    task,
    action: 'rewrite',
    reason: 'the plan changed',
    by: 'dev-manager',
    text: 'new text',
    acceptanceCriteria: [WIDGET_LINE],
  }, routes);
  assert.equal(out.ok, false);
  assert.equal(out.refusedBy, 'text-drop');
  assert.match(out.reason, /only the owner can amend/);
  assert.equal(calls.length, 0);
});

test('a rewrite whose text loses a line with a check word is refused text-drop and calls no route', async () => {
  const { task, calls, routes } = rewriteTask('old text\nrefuse empty input', [WIDGET_LINE]);
  const out = await takeAction({
    task,
    action: 'rewrite',
    reason: 'the plan changed',
    by: 'dev-manager',
    text: 'new text',
    acceptanceCriteria: [WIDGET_LINE],
  }, routes);
  assert.equal(out.ok, false);
  assert.equal(out.refusedBy, 'text-drop');
  assert.match(out.reason, /refuse empty input/);
  assert.equal(calls.length, 0);
});

test('a rewrite that keeps every owner and check line and changes the rest is accepted', async () => {
  const { task, calls, routes } = rewriteTask('old text\nrefuse empty input\nonly the owner can amend', [WIDGET_LINE, OWNER_LINE]);
  const out = await takeAction({
    task,
    action: 'rewrite',
    reason: 'the plan changed',
    by: 'dev-manager',
    text: 'new text\nrefuse empty input\nonly the owner can amend',
    acceptanceCriteria: [OWNER_LINE],
    dropped: [{ line: WIDGET_LINE, shownBy: 'src/widget.js:12' }],
  }, routes);
  assert.equal(out.ok, true);
  assert.equal(calls.length, 1);
});

test('a successful rewrite leaves the old text and old list in history', async () => {
  const { task, hist, routes } = rewriteFixture();
  const out = await takeAction({ task, action: 'rewrite', reason: 'the plan changed', by: 'dev-manager', text: 'new text', acceptanceCriteria: [OWNER_LINE], dropped: [{ line: WIDGET_LINE, shownBy: 'src/widget.js:12' }] }, routes);
  assert.equal(out.ok, true);
  const entry = hist.calls.find((c) => c.event === 'manager-action-rewrite-old');
  assert.ok(entry);
  assert.equal(entry.fields.old.text, 'old text');
  assert.deepEqual(entry.fields.old.acceptanceCriteria, [WIDGET_LINE, OWNER_LINE]);
});

test('a dropped check-word text line that shows path:number is accepted, and the old text stays in history', async () => {
  const { task, calls, hist, routes } = rewriteTask('old text\nrefuse empty input', [WIDGET_LINE]);
  const out = await takeAction({
    task,
    action: 'rewrite',
    reason: 'the plan changed',
    by: 'dev-manager',
    text: 'new text',
    acceptanceCriteria: [WIDGET_LINE],
    dropped: [{ line: 'refuse empty input', shownBy: 'src/guard.js:9' }],
  }, routes);
  assert.equal(out.ok, true);
  assert.equal(calls.length, 1);
  const entry = hist.calls.find((c) => c.event === 'manager-action-rewrite-old');
  assert.ok(entry);
  assert.equal(entry.fields.old.text, 'old text\nrefuse empty input');
});

test('a check-word text line that no dropped entry names is refused text-drop and calls no route', async () => {
  const { task, calls, routes } = rewriteTask('old text\nrefuse empty input', [WIDGET_LINE]);
  const out = await takeAction({
    task,
    action: 'rewrite',
    reason: 'the plan changed',
    by: 'dev-manager',
    text: 'new text',
    acceptanceCriteria: [WIDGET_LINE],
    dropped: [{ line: 'some other line', shownBy: 'src/guard.js:9' }],
  }, routes);
  assert.equal(out.ok, false);
  assert.equal(out.refusedBy, 'text-drop');
  assert.equal(calls.length, 0);
});

test('a listed text line about the owner is refused text-drop and calls no route', async () => {
  const { task, calls, routes } = rewriteTask('old text\nonly the owner can amend', [WIDGET_LINE]);
  const out = await takeAction({
    task,
    action: 'rewrite',
    reason: 'the plan changed',
    by: 'dev-manager',
    text: 'new text',
    acceptanceCriteria: [WIDGET_LINE],
    dropped: [{ line: 'only the owner can amend', shownBy: 'src/chain.js:40' }],
  }, routes);
  assert.equal(out.ok, false);
  assert.equal(out.refusedBy, 'text-drop');
  assert.equal(calls.length, 0);
});

test('a listed text line whose shownBy has no line number is refused text-drop and calls no route', async () => {
  const { task, calls, routes } = rewriteTask('old text\nrefuse empty input', [WIDGET_LINE]);
  const out = await takeAction({
    task,
    action: 'rewrite',
    reason: 'the plan changed',
    by: 'dev-manager',
    text: 'new text',
    acceptanceCriteria: [WIDGET_LINE],
    dropped: [{ line: 'refuse empty input', shownBy: 'src/guard.js' }],
  }, routes);
  assert.equal(out.ok, false);
  assert.equal(out.refusedBy, 'text-drop');
  assert.equal(calls.length, 0);
});

test('rewrite without text or with an empty list is refused as input and calls no route', async () => {
  for (const fields of [{ text: '', acceptanceCriteria: [OWNER_LINE] }, { text: 'new text', acceptanceCriteria: [] }]) {
    const { task, calls, routes } = rewriteFixture();
    const out = await takeAction({ task, action: 'rewrite', reason: 'the plan changed', by: 'dev-manager', ...fields }, routes);
    assert.equal(out.ok, false);
    assert.equal(out.refusedBy, 'input');
    assert.equal(calls.length, 0);
  }
});

const FORM = require('./acceptance-form-rules.json');

test('a rewrite that breaks several form rules gets one refusal naming each with its line, and no route call', async () => {
  const long = 'x'.repeat(FORM.maxLineChars + 1);
  const cases = [
    ['', undefined, ['text is required', 'a non-empty acceptanceCriteria list is required']],
    ['new text', [], ['a non-empty acceptanceCriteria list is required']],
    ['new text', ['ok', long, ' '], [`acceptanceCriteria line 2 has ${FORM.maxLineChars + 1} characters, at most ${FORM.maxLineChars} are allowed`, 'acceptanceCriteria line 3 is not text']],
    [' ', Array(FORM.maxLines + 1).fill('a'), ['text is required', `acceptanceCriteria has ${FORM.maxLines + 1} lines, at most ${FORM.maxLines} are allowed`]],
  ];
  for (const [text, acceptanceCriteria, broken] of cases) {
    const { task, calls, routes } = rewriteTask('old text', []);
    const out = await takeAction({ task, action: 'rewrite', reason: 'why', by: 'dev-manager', text, acceptanceCriteria }, routes);
    assert.strictEqual(out.ok, false);
    assert.strictEqual(out.refusedBy, 'input');
    assert.strictEqual(out.reason, broken.join('; '));
    assert.strictEqual(calls.length, 0);
  }
});

test('a rewrite exactly at both limits reaches the route unchanged', async () => {
  const { task, calls, routes } = rewriteTask('old text', []);
  const list = Array(FORM.maxLines).fill('\u{1F600}'.repeat(FORM.maxLineChars)); // characters, not UTF-16 units, as the amend route counts
  const out = await takeAction({ task, action: 'rewrite', reason: 'why', by: 'dev-manager', text: 'new text', acceptanceCriteria: list }, routes);
  assert.strictEqual(out.ok, true);
  assert.deepStrictEqual(calls[0].args.acceptanceCriteria, list);
});

test('an action named in the refused list is refused by name and writes exactly one refused line', async () => {
  const hist = fakeHistory();
  let routeCalls = 0;
  const routes = { appendHistory: hist.appendHistory, readChain: () => ({ ownerOnlyKinds: [] }), merge: async () => { routeCalls += 1; return { ok: true }; } };
  const out = await takeAction({ task: { id: 'N1' }, action: 'merge', reason: 'why', by: 'dev-manager' }, routes);
  assert.equal(out.ok, false);
  assert.equal(out.refusedBy, 'name');
  assert.match(out.reason, /refused by name/);
  assert.equal(routeCalls, 0);
  assert.equal(hist.calls.length, 1);
  assert.equal(hist.calls[0].event, 'manager-action-refused');
});

test('the refusal count rises by one per refusal for one task and action, and another task keeps its own count', async () => {
  const hist = fakeHistory();
  const routes = { appendHistory: hist.appendHistory, readChain: () => ({ ownerOnlyKinds: [] }) };
  const refuseLeave = (id) => takeAction({ task: { id }, action: 'leave', by: 'dev-manager' }, routes);
  await refuseLeave('C1');
  await refuseLeave('C1');
  await refuseLeave('C2');
  // same task, different action: its own count starts at 1
  await takeAction({ task: { id: 'C1' }, action: 'rewrite', by: 'dev-manager' }, routes);
  const counts = hist.calls.map((c) => [c.taskId, c.fields.count]);
  assert.deepEqual(counts, [['C1', 1], ['C1', 2], ['C2', 1], ['C1', 1]]);
});

test('a single acceptance line of exactly the form limit is accepted, and one character more is refused naming that line', async () => {
  const atLimit = 'y'.repeat(FORM.maxLineChars);
  const ok = rewriteTask('old text', []);
  const accepted = await takeAction({ task: ok.task, action: 'rewrite', reason: 'why', by: 'dev-manager', text: 'new text', acceptanceCriteria: [atLimit] }, ok.routes);
  assert.strictEqual(accepted.ok, true);
  assert.strictEqual(ok.calls.length, 1);
  assert.deepStrictEqual(ok.calls[0].args.acceptanceCriteria, [atLimit]);
  const over = rewriteTask('old text', []);
  const refused = await takeAction({ task: over.task, action: 'rewrite', reason: 'why', by: 'dev-manager', text: 'new text', acceptanceCriteria: [atLimit + 'y'] }, over.routes);
  assert.strictEqual(refused.ok, false);
  assert.strictEqual(refused.refusedBy, 'input');
  assert.match(refused.reason, /acceptanceCriteria line 1 has/);
  assert.strictEqual(over.calls.length, 0);
});
