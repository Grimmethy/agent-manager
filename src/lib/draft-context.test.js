'use strict';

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

test('skips decompose for a feature-forge raised task', async () => {
  const task = {
    promptContext: { raisedFrom: 'feature-forge:remove-the-unused-pause-claude-switch/FF-1' },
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

test('skips decompose for feature-forge raisedFrom with nested path', async () => {
  const task = {
    promptContext: { raisedFrom: 'feature-forge:src/lib/foo.js/bar-item/FF-3' },
  };
  const ctx = makeMockCtx();
  const result = await runPreliminaryDecomposeGate(task, ctx);
  assert.equal(result, false, 'gate must return false');
  assert.equal(ctx.calls.length, 0, 'decompose pass must not run');
});

test('skips decompose when raisedFrom is exactly the prefix', async () => {
  const task = {
    promptContext: { raisedFrom: 'feature-forge:' },
  };
  const ctx = makeMockCtx();
  const result = await runPreliminaryDecomposeGate(task, ctx);
  assert.equal(result, false, 'gate must return false');
  assert.equal(ctx.calls.length, 0, 'decompose pass must not run');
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
