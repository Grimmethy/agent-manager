'use strict';
require('../test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { runPreliminaryDecomposeGate } = require('./draft-context.js');

// Minimal mock ctx: runPreliminaryDecomposeGate only uses ctx.maybeLocked,
// ctx.resolvedCallIsLocal, and ctx.resolvedLocalCall inside the decompose branch.
// We spy on the decompose call by wrapping ctx.maybeLocked.
function makeMockCtx() {
  const calls = [];
  return {
    calls,
    maybeLocked: async (_isLocal, fn, _pass) => {
      const result = await fn();
      calls.push(result);
      return result;
    },
    resolvedCallIsLocal: true,
    resolvedLocalCall: () => ({ text: '', subTasks: [] }),
  };
}

test('skips decompose for a piece of a feature-forge item', async () => {
  const task = {
    promptContext: { raisedFrom: 'feature-forge:remove-the-unused-pause-claude-switch/FF-1/1a' },
  };
  const ctx = makeMockCtx();
  const result = await runPreliminaryDecomposeGate(task, ctx);
  assert.equal(result, false, 'gate must return false (not decompose)');
  assert.equal(ctx.calls.length, 0, 'decompose pass must not run');
});

test('still runs decompose for a non-feature-forge fresh adhoc task', async () => {
  const task = {
    promptContext: { raisedFrom: 'adhoc:human-filed-task' },
  };
  const ctx = makeMockCtx();
  const result = await runPreliminaryDecomposeGate(task, ctx);
  assert.equal(result, false, 'no subTasks -> gate returns false after decompose');
  assert.equal(ctx.calls.length, 1, 'decompose pass must run exactly once');
});

test('still runs decompose when raisedFrom lacks the feature-forge: prefix', async () => {
  const task = {
    promptContext: { raisedFrom: 'feature-forge-no-colon/task' },
  };
  const ctx = makeMockCtx();
  const result = await runPreliminaryDecomposeGate(task, ctx);
  assert.equal(result, false, 'gate must return false');
  assert.equal(ctx.calls.length, 1, 'decompose pass must still run');
});

test('size-checks a whole feature-forge item', async () => {
  const task = {
    promptContext: { raisedFrom: 'feature-forge:remove-the-unused-pause-claude-switch/FF-3' },
  };
  const ctx = makeMockCtx();
  const result = await runPreliminaryDecomposeGate(task, ctx);
  assert.equal(result, false, 'gate must return false');
  assert.equal(ctx.calls.length, 1, 'decompose pass must run');
});

// A fake split plugin that makes one model call and, like the real one, turns a failed call into "no split".
async function withPlugin(answer, run) {
  const { getDecomposePassRunner, setDecomposePassRunner } = require('../decompose-pass-route.js');
  const saved = getDecomposePassRunner();
  setDecomposePassRunner({ runDecomposePass: async (_task, { call }) => { try { await call({}); } catch { return null; } return null; } });
  const ctx = { maybeLocked: async (_l, fn) => fn(), resolvedCallIsLocal: true, resolvedLocalCall: async () => answer() };
  try { return await run(ctx); } finally { setDecomposePassRunner(saved); }
}

for (const [name, answer] of [['throws', () => { throw new Error('no model is free'); }], ['is empty', () => ({ response: '  ' })]]) {
  test(`a size check whose model call ${name} leaves the request waiting`, async () => {
    const task = { promptContext: { raisedFrom: 'adhoc:x' }, redoSplit: true };
    const verdict = await withPlugin(answer, (ctx) => runPreliminaryDecomposeGate(task, ctx));
    assert.equal(verdict.succeeded, false);
    assert.match(verdict.reason, /size check failed/);
    assert.equal(task.redoSplit, true, 'the redo is still owed');
    assert.match(task.history.at(-1).detail, /not building uncut/);
  });
}

test('a size check that needs a product decision asks the owner and builds nothing', async () => {
  const task = { promptContext: { raisedFrom: 'adhoc:x' } };
  const verdict = await withPlugin(() => ({ response: 'Sure. {"needs_owner": "One inbox or two?"}' }), (ctx) => runPreliminaryDecomposeGate(task, ctx));
  assert.deepEqual(verdict, { succeeded: true, blocked: false, needsClarification: true });
  assert.equal(task.needsClarification.openQuestions, 'One inbox or two?');
});

test('the draft returns the size check verdict as it is and runs no build pass', async () => {
  const { draftAdhocBranch } = require('./draft-context.js');
  const task = { promptContext: { raisedFrom: 'adhoc:x' } };
  let built = false;
  const verdict = await withPlugin(() => ({ response: '{"needs_owner": "Which one?"}' }), (ctx) => draftAdhocBranch(task, { ...ctx, draftAdhocViaLocalAgenticWriteFn: async () => { built = true; return { succeeded: true }; } }));
  assert.equal(verdict.needsClarification, true);
  assert.equal(built, false);
});

// A split plugin that records the hint each call was given and answers with the next of `answers`.
async function withAnswers(answers, run) {
  const { getDecomposePassRunner, setDecomposePassRunner } = require('../decompose-pass-route.js');
  const saved = getDecomposePassRunner();
  const hints = [];
  setDecomposePassRunner({ runDecomposePass: async (task, { call }) => { hints.push(task._mustChoose || ''); try { await call({}); } catch { /* seen by the gate */ } return null; } });
  const ctx = { maybeLocked: async (_l, fn) => fn(), resolvedCallIsLocal: true, resolvedLocalCall: async () => { const next = answers.shift(); if (next instanceof Error) throw next; return { response: next }; } };
  try { return { verdict: await run(ctx), hints }; } finally { setDecomposePassRunner(saved); }
}

for (const question of ['Option A or Option B?', 'Should it be fix 3a or option 3b?', 'Keep `working: true` set?', 'Put it in scout-trigger.json?']) {
  test(`a how-to-build question is asked once more: ${question}`, async () => {
    const task = { promptContext: { raisedFrom: 'adhoc:x' } };
    const { verdict, hints } = await withAnswers([JSON.stringify({ needs_owner: question }), '{"one_pass": true}'], (ctx) => runPreliminaryDecomposeGate(task, ctx));
    assert.equal(verdict, false, 'the build goes ahead');
    assert.equal(hints.length, 2);
    assert.deepEqual(hints, ['', question], 'only the second call is told to choose');
    assert.equal(task.needsClarification, undefined);
    assert.equal(task._mustChoose, undefined);
  });
}

test('a model that still asks reaches the owner, after one more try only', async () => {
  const task = { promptContext: { raisedFrom: 'adhoc:x' } };
  const q = '{"needs_owner": "Option A or Option B?"}';
  const { verdict, hints } = await withAnswers([q, q, q], (ctx) => runPreliminaryDecomposeGate(task, ctx));
  assert.equal(verdict.needsClarification, true);
  assert.equal(hints.length, 2);
});

test('a product question is not asked again', async () => {
  const task = { promptContext: { raisedFrom: 'adhoc:x' } };
  const { verdict, hints } = await withAnswers(['{"needs_owner": "Should buyers see one inbox or two?"}'], (ctx) => runPreliminaryDecomposeGate(task, ctx));
  assert.equal(verdict.needsClarification, true);
  assert.equal(hints.length, 1);
});

test('a second call that fails leaves the task waiting', async () => {
  const task = { promptContext: { raisedFrom: 'adhoc:x' } };
  const { verdict } = await withAnswers(['{"needs_owner": "Option A or B?"}', new Error('no model is free')], (ctx) => runPreliminaryDecomposeGate(task, ctx));
  assert.equal(verdict.succeeded, false);
  assert.match(verdict.reason, /size check failed/);
});

test('a size check that says one pass lets the build go ahead', async () => {
  const task = { promptContext: { raisedFrom: 'adhoc:x' } };
  assert.equal(await withPlugin(() => ({ response: '{"one_pass": true}' }), (ctx) => runPreliminaryDecomposeGate(task, ctx)), false);
});

// 2026-12-08 (the 600 s local-turn wait): the local-agentic-write pass is NOT locked as a whole -- its model calls each take their own
// 'draft' ticket inside runPlanWithTools -- so an interactive chat/grill turn gets the GPU between two of its turns. Other passes stay locked.
test('maybeLocked: local-agentic-write runs without a whole-pass lock but still reports working/local-agentic-write; plan stays locked', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { resolveDraftContext, PER_CALL_LOCKED_PASSES } = require('./draft-context.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-context-lock-'));
  const saved = { r: process.env.AGENT_MANAGER_REPO_ROOT, p: process.env.AGENT_MANAGER_PIPELINE_DIR, i: process.env.AGENT_MANAGER_INSTANCE_ID, d: process.env.AGENT_MANAGER_INSTANCES_DIR };
  process.env.AGENT_MANAGER_REPO_ROOT = dir;
  process.env.AGENT_MANAGER_PIPELINE_DIR = dir;
  process.env.AGENT_MANAGER_INSTANCE_ID = 'lane-test';
  process.env.AGENT_MANAGER_INSTANCES_DIR = path.join(dir, 'instances');
  try {
    const locked = [];
    const withLockFn = async (_d, fn, key) => { locked.push(key); return fn(); };
    const ctx = resolveDraftContext({ id: 'adhoc-lock-test', domain: 'adhoc', source: 'manual' }, { localCall: async () => ({ response: '' }), withLockFn });
    assert.ok(PER_CALL_LOCKED_PASSES.has('local-agentic-write'));
    let ran = 0;
    let seenDuringPass = null;
    const out = await ctx.maybeLocked(true, async () => {
      ran += 1;
      seenDuringPass = JSON.parse(fs.readFileSync(path.join(dir, 'instances', 'lane-test.json'), 'utf8'));
      return 'agentic';
    }, 'local-agentic-write');
    assert.equal(out, 'agentic');
    assert.equal(ran, 1);
    assert.deepEqual(locked, [], 'the whole agentic write pass must not take the GPU lock');
    assert.equal(seenDuringPass.status, 'working');
    assert.equal(seenDuringPass.currentPass, 'local-agentic-write');
    await ctx.maybeLocked(true, async () => 'p', 'plan');
    assert.equal(locked.length, 1, 'a single-call pass (plan) is still locked');
  } finally {
    for (const [k, v] of [['AGENT_MANAGER_REPO_ROOT', saved.r], ['AGENT_MANAGER_PIPELINE_DIR', saved.p], ['AGENT_MANAGER_INSTANCE_ID', saved.i], ['AGENT_MANAGER_INSTANCES_DIR', saved.d]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('maybeLocked / maybeLockedOn: a Claude model takes no GPU lock, a local one does', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { resolveDraftContext } = require('./draft-context.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-context-claude-'));
  const saved = { r: process.env.AGENT_MANAGER_REPO_ROOT, p: process.env.AGENT_MANAGER_PIPELINE_DIR, i: process.env.AGENT_MANAGER_INSTANCE_ID, d: process.env.AGENT_MANAGER_INSTANCES_DIR };
  process.env.AGENT_MANAGER_REPO_ROOT = dir;
  process.env.AGENT_MANAGER_PIPELINE_DIR = dir;
  delete process.env.AGENT_MANAGER_INSTANCE_ID;
  process.env.AGENT_MANAGER_INSTANCES_DIR = path.join(dir, 'instances');
  try {
    const locked = [];
    const withLockFn = async (_d, fn, key) => { locked.push(key); return fn(); };
    const ctx = resolveDraftContext({ id: 'adhoc-claude-lock', domain: 'adhoc', source: 'manual' }, { localCall: async () => ({ response: '' }), withLockFn });
    assert.equal(await ctx.maybeLockedOn('claude-haiku-5-5', async () => 'c', 'critique'), 'c');
    assert.deepEqual(locked, []);
    await ctx.maybeLockedOn('qwen2.5:3b', async () => 'q', 'critique');
    assert.deepEqual(locked, ['qwen2.5:3b']);
    // A lane whose own model is Claude (the gateway lanes): a single-call pass takes no lock either.
    const model = process.env.LOCAL_MODEL;
    process.env.LOCAL_MODEL = 'claude-haiku-5-5';
    try {
      const cloud = resolveDraftContext({ id: 'adhoc-claude-lane', domain: 'adhoc', source: 'manual' }, { localCall: async () => ({ response: '' }), withLockFn });
      assert.equal(await cloud.maybeLocked(true, async () => 'p', 'plan'), 'p');
      assert.deepEqual(locked, ['qwen2.5:3b']);
    } finally {
      if (model === undefined) delete process.env.LOCAL_MODEL; else process.env.LOCAL_MODEL = model;
    }
  } finally {
    for (const [k, v] of [['AGENT_MANAGER_REPO_ROOT', saved.r], ['AGENT_MANAGER_PIPELINE_DIR', saved.p], ['AGENT_MANAGER_INSTANCE_ID', saved.i], ['AGENT_MANAGER_INSTANCES_DIR', saved.d]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const rejectedSplit = () => ({
  promptContext: { raisedFrom: 'adhoc:human-filed-task' },
  adhocResolution: 'decompose',
  localRejectCount: 1,
  priorRejectionFeedback: ['deliverable 3 is not covered by any piece'],
  redoSplit: true,
});

test('a rejected split is split again with the review reasons in the hint', async () => {
  const task = rejectedSplit();
  let hint = null;
  const ctx = makeMockCtx();
  ctx.maybeLocked = async (_isLocal, fn) => { hint = task._decomposeHint; ctx.calls.push(1); await fn(); return null; };
  assert.equal(await runPreliminaryDecomposeGate(task, ctx), false);
  assert.equal(ctx.calls.length, 1, 'decompose pass must run again');
  assert.match(hint, /rejected by review/);
  assert.match(hint, /deliverable 3 is not covered/);
  assert.equal(task.redoSplit, undefined, 'the redo is consumed');
  assert.equal(task._decomposeHint, undefined, 'the hint is never persisted');
  assert.match(task.history.at(-1).detail, /produced no split -- building the whole task/);
});

test('a rejected split that now yields two pieces concludes as a decompose', async () => {
  const task = rejectedSplit();
  const ctx = makeMockCtx();
  ctx.maybeLocked = async () => ({ subTasks: [{ title: 'a', rawText: 'a' }, { title: 'b', rawText: 'b' }] });
  assert.equal(await runPreliminaryDecomposeGate(task, ctx), true);
  assert.equal(task.subTaskProposals.length, 2);
});

test('a rejected ordinary diff still skips the gate', async () => {
  const task = rejectedSplit();
  delete task.redoSplit;
  delete task.adhocResolution;
  const ctx = makeMockCtx();
  assert.equal(await runPreliminaryDecomposeGate(task, ctx), false);
  assert.equal(ctx.calls.length, 0);
});

const unitsPlan = 'UNITS:\nUNIT 1: a\nFiles: `src/a.js`\nAfter: none\nbody a\nUNIT 2: b\nFiles: `src/b.js`\nAfter: 1\nbody b\nEND UNITS\n';

test('a plan with units is split from them with no model call', async () => {
  const task = { title: 'big', promptContext: {}, planResponse: unitsPlan };
  const ctx = makeMockCtx();
  assert.equal(await runPreliminaryDecomposeGate(task, ctx), true);
  assert.equal(ctx.calls.length, 0);
  assert.equal(task.subTaskProposals.length, 2);
  assert.equal(task.subTaskProposals[1].after, 0);
  assert.ok(task.history.some((e) => /from the plan units/.test(e.detail || '')));
});

test('a redo of a rejected split ignores the plan units and asks the model', async () => {
  const task = { ...rejectedSplit(), planResponse: unitsPlan };
  const ctx = makeMockCtx();
  await runPreliminaryDecomposeGate(task, ctx);
  assert.equal(ctx.calls.length, 1);
});

test('a task naming a large file puts its size in the split hint', async () => {
  const task = { title: 'edit src/local-draft.js, src/prompts.js and src/reject-retry-check.js', promptContext: {} };
  let hint = null;
  const ctx = makeMockCtx();
  ctx.maybeLocked = async () => { hint = task._decomposeHint; return null; };
  await runPreliminaryDecomposeGate(task, ctx);
  assert.match(hint, /Size facts[\s\S]*src\/local-draft\.js: \d+ lines/);
});

// ---- a split that leaves an acceptance line uncovered is made again before review (owner 2026-12-15, first-pass stage 1) ----
// A split plugin that answers each call with the next of `splits` (a split is { subTasks }, or null for "no usable split") and records the hint it was given.
async function withSplits(splits, run) {
  const { getDecomposePassRunner, setDecomposePassRunner } = require('../decompose-pass-route.js');
  const saved = getDecomposePassRunner();
  const hints = [];
  setDecomposePassRunner({ runDecomposePass: async (task) => { hints.push(task._decomposeHint || ''); return splits.shift() || null; } });
  const ctx = { maybeLocked: async (_l, fn) => fn(), resolvedCallIsLocal: true, resolvedLocalCall: async () => ({ response: '' }) };
  try { return { verdict: await run(ctx), hints }; } finally { setDecomposePassRunner(saved); }
}
const step = (title, covers) => ({ title, rawText: `${title}: do it.`, ...(covers ? { covers } : {}) });
const splitTask = (extra = {}) => ({ promptContext: { raisedFrom: 'adhoc:x', acceptanceCriteria: ['the list shows held rows', 'a failed fetch keeps the rows'] }, ...extra });

test('a split that leaves an acceptance line uncovered is redone with the gap, and the covered redo is the one used', async () => {
  const task = splitTask();
  const gap = { subTasks: [step('one', [1]), step('two', [1])] };
  const whole = { subTasks: [step('one', [1]), step('two', [2])] };
  const { verdict, hints } = await withSplits([gap, whole], (ctx) => runPreliminaryDecomposeGate(task, ctx));
  assert.equal(verdict, true);
  assert.equal(hints.length, 2);
  assert.match(hints[1], /rejected by review[\s\S]*split-covers/);
  assert.deepEqual(task.subTaskProposals.map((s) => s.covers), [[1], [2]]);
  assert.ok(task.history.some((e) => /split redone before review \(1\/2\)/.test(e.detail)));
  assert.match(task.implementResponse, /spans 2 independent pieces/);
});

test('a covered split is asked for once and goes to review unchanged', async () => {
  const task = splitTask();
  const { verdict, hints } = await withSplits([{ subTasks: [step('one', [1]), step('two', [2])] }], (ctx) => runPreliminaryDecomposeGate(task, ctx));
  assert.equal(verdict, true);
  assert.equal(hints.length, 1);
  assert.ok(!(task.history || []).some((e) => /split redone/.test(e.detail)));
});

test('a split with no Covers lines, or a request with a recorded decision, is not redone', async () => {
  const noCovers = splitTask();
  const a = await withSplits([{ subTasks: [step('one'), step('two')] }], (ctx) => runPreliminaryDecomposeGate(noCovers, ctx));
  assert.equal(a.hints.length, 1);
  const decided = splitTask();
  decided.promptContext.rawText = 'Do it.\n\nHUMAN DESIGN DECISION: line 2 moves out of this task.';
  const b = await withSplits([{ subTasks: [step('one', [1]), step('two', [1])] }], (ctx) => runPreliminaryDecomposeGate(decided, ctx));
  assert.equal(b.hints.length, 1);
  assert.equal(decided.subTaskProposals.length, 2);
});

test('a redo that gives no usable split keeps the split already made, and a gap that stays is redone only up to the retry limit', async () => {
  const { MAX_LOCAL_REJECT_RETRIES } = require('../reject-retry-check.js');
  const gap = () => ({ subTasks: [step('one', [1]), step('two', [1])] });
  const none = splitTask();
  const a = await withSplits([gap(), null], (ctx) => runPreliminaryDecomposeGate(none, ctx));
  assert.equal(a.verdict, true);
  assert.deepEqual(none.subTaskProposals.map((s) => s.covers), [[1], [1]], 'review is the backstop');
  const oneStep = splitTask();
  await withSplits([gap(), { subTasks: [step('only', [1])] }], (ctx) => runPreliminaryDecomposeGate(oneStep, ctx));
  assert.deepEqual(oneStep.subTaskProposals.map((s) => s.covers), [[1], [1]], 'a one-step redo is not a split');
  const stays = splitTask();
  const b = await withSplits([gap(), gap(), gap(), gap()], (ctx) => runPreliminaryDecomposeGate(stays, ctx));
  assert.equal(b.hints.length, 1 + MAX_LOCAL_REJECT_RETRIES);
  assert.equal(stays.adhocResolution, 'decompose');
});

// ---- askBackAllowed agrees with the size check ----
const { askBackAllowed, BUILD_CHOICE_RE } = require('../agentic-draft-common.js');

test('askBackAllowed agrees with the size check for build-choice questions', () => {
  const questions = [
    'Should we use `src/foo.js` or `src/bar.js`?',
    'Option A or Option B?',
    'Keep `working: true` set?',
    'Put it in scout-trigger.json?',
    'Use TypeScript or JavaScript?',
  ];
  for (const question of questions) {
    const allowedByHelper = askBackAllowed(question, undefined);
    const allowedBySizeCheck = BUILD_CHOICE_RE.test(question);
    assert.equal(allowedByHelper, allowedBySizeCheck, `agreement for: ${question}`);
  }
});
