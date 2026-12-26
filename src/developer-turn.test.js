'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { runDeveloperTurn, HANDOFF_KINDS } = require('./developer-turn.js');

const CASE = { taskId: 'HUB0001', featureId: 'F1', causeClass: 'missing-file', extraRoots: ['/r/a'], readOnlyRoots: ['/r/b'] };

function fakeDeps(reply, opts = {}) {
  const calls = { plan: [], logs: [] };
  const deps = {
    runPlanWithTools: async (args) => {
      calls.plan.push(args);
      if (opts.throws) throw new Error('boom');
      return { response: reply, toolCallLog: [], turnsUsed: 1, toolsDisabled: !!opts.toolsDisabled };
    },
    logDeveloperCase: (entry) => { calls.logs.push(entry); return true; },
  };
  return { deps, calls };
}

function handoffFor(kind) {
  if (kind === 'rewrite-split') return { kind, parts: [{ title: 'a' }, { title: 'b' }] };
  return { kind };
}

for (const kind of HANDOFF_KINDS) {
  test(`returns exactly the ${kind} handoff`, async () => {
    const { deps, calls } = fakeDeps(JSON.stringify(handoffFor(kind)));
    const out = await runDeveloperTurn({ caseInput: CASE, level: 'feature-developer' }, deps);
    assert.deepEqual(out, handoffFor(kind));
    assert.equal(calls.logs.length, 1);
    assert.equal(calls.logs[0].outcome, kind);
  });
}

test('prose-only reply returns null and logs null-turn', async () => {
  const { deps, calls } = fakeDeps('I looked around and could not decide.');
  const out = await runDeveloperTurn({ caseInput: CASE, level: 'feature-developer' }, deps);
  assert.equal(out, null);
  assert.equal(calls.logs[0].action, 'pass-up');
  assert.equal(calls.logs[0].outcome, 'null-turn');
});

test('invalid rewrite-split returns null and logs pass-up invalid-split', async () => {
  const { deps, calls } = fakeDeps(JSON.stringify({ kind: 'rewrite-split', parts: [{ title: 'only one' }] }));
  const out = await runDeveloperTurn({ caseInput: CASE, level: 'feature-developer' }, deps);
  assert.equal(out, null);
  assert.equal(calls.logs[0].action, 'pass-up');
  assert.equal(calls.logs[0].outcome, 'invalid-split');
});

test('unknown kind returns null and logs bad-kind', async () => {
  const { deps, calls } = fakeDeps(JSON.stringify({ kind: 'delete-everything' }));
  const out = await runDeveloperTurn({ caseInput: CASE, level: 'feature-developer' }, deps);
  assert.equal(out, null);
  assert.equal(calls.logs[0].outcome, 'bad-kind');
});

test('protected case: tools-disabled prose answer is a null turn, never archive', async () => {
  const { deps, calls } = fakeDeps('Here is my analysis in prose.', { toolsDisabled: true });
  const out = await runDeveloperTurn({ caseInput: CASE, level: 'feature-developer' }, deps);
  assert.equal(out, null);
  assert.equal(calls.logs[0].outcome, 'null-turn');
  assert.ok(!calls.logs.some((l) => l.outcome === 'archive' || l.action === 'archive'));
});

test('a thrown turn error returns null and logs turn-error', async () => {
  const { deps, calls } = fakeDeps('', { throws: true });
  const out = await runDeveloperTurn({ caseInput: CASE, level: 'feature-developer' }, deps);
  assert.equal(out, null);
  assert.equal(calls.logs[0].outcome, 'turn-error');
});

test('runPlanWithTools is never called with allowWrite true and gets the case roots', async () => {
  const { deps, calls } = fakeDeps(JSON.stringify({ kind: 'send-back' }));
  await runDeveloperTurn({ caseInput: CASE, level: 'feature-developer' }, deps);
  assert.equal(calls.plan.length, 1);
  assert.equal(calls.plan[0].allowWrite, false);
  assert.deepEqual(calls.plan[0].extraRoots, ['/r/a']);
  assert.deepEqual(calls.plan[0].readOnlyRoots, ['/r/b']);
});
