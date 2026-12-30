'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { withToolTimeout } = require('./tool-timeout-log.js');

const sleep = (ms, value) => new Promise((resolve) => setTimeout(() => resolve(value), ms));

test('timeout logs one line containing tool, limit_ms and elapsed_ms', async () => {
  const lines = [];
  const run = withToolTimeout({
    tool: 'slow_tool',
    limitMs: 50,
    handler: () => sleep(200, 'late'),
    log: (line) => lines.push(line),
  });

  const result = await run();

  assert.equal(lines.length, 1);
  assert.match(lines[0], /tool=slow_tool/);
  assert.match(lines[0], /limit_ms=50/);
  assert.match(lines[0], /elapsed_ms=\d+/);
  const elapsed = Number(/elapsed_ms=(\d+)/.exec(lines[0])[1]);
  assert.ok(elapsed >= 40, `elapsed_ms should be near the 50ms limit, got ${elapsed}`);
  assert.equal(result.timedOut, true);
});

test('fast handler returns its value unchanged and logs nothing', async () => {
  const lines = [];
  const run = withToolTimeout({
    tool: 'fast_tool',
    limitMs: 1000,
    handler: async () => ({ ok: 42 }),
    log: (line) => lines.push(line),
  });

  assert.deepEqual(await run(), { ok: 42 });
  assert.equal(lines.length, 0);
});

test('invalid input throws TypeError', () => {
  assert.throws(() => withToolTimeout({ tool: '', limitMs: 50, handler: () => {} }), TypeError);
  assert.throws(() => withToolTimeout({ tool: 't', limitMs: 0, handler: () => {} }), TypeError);
  assert.throws(() => withToolTimeout({ tool: 't', limitMs: 50, handler: 'nope' }), TypeError);
});

test('runToolHandler: the tool time limit applies to a plain handler and not to one that ends only when stuck', async () => {
  const { runToolHandler } = require('./tool-timeout-log.js');
  const slow = () => new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 60));
  const lines = [];
  const limited = await runToolHandler({ tool: 'grep_codebase', limitMs: 10, handler: slow, args: {}, log: (l) => lines.push(l) });
  assert.equal(limited.timedOut, true);
  const own = () => slow();
  own.endsOnlyWhenStuck = true;
  assert.deepEqual(await runToolHandler({ tool: 'run_bash', limitMs: 10, handler: own, args: {}, log: (l) => lines.push(l) }), { ok: true });
  assert.equal(lines.length, 1);
});
