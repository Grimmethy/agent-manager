'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { partialResult, recordIfThrows } = require('./partial-usage.js');

test('partialResult: the sums of the completed calls, or null when no call completed', () => {
  assert.deepEqual(partialResult({ calls: 3, prompt_eval_count: 4500, eval_count: 120, eval_duration: 9 }), { turnsUsed: 3, prompt_eval_count: 4500, eval_count: 120, eval_duration: 9 });
  assert.deepEqual(partialResult({ calls: 1 }), { turnsUsed: 1, prompt_eval_count: 0, eval_count: 0, eval_duration: 0 });
  for (const sink of [null, undefined, {}, { calls: 0, prompt_eval_count: 9 }, 'x']) assert.equal(partialResult(sink), null);
});

test('recordIfThrows: a loop that throws records its completed turns once and rejects with the same error', async () => {
  const sink = {};
  const boom = new Error('gateway unreachable');
  const rows = [];
  const loop = (async () => { sink.calls = 2; sink.prompt_eval_count = 3000; sink.eval_count = 80; sink.eval_duration = 5; throw boom; })();
  await assert.rejects(recordIfThrows(loop, sink, (r) => rows.push(r)), (e) => e === boom);
  assert.deepEqual(rows, [{ turnsUsed: 2, prompt_eval_count: 3000, eval_count: 80, eval_duration: 5 }]);
});

test('recordIfThrows: nothing is recorded when the loop succeeds, or throws before any call completed; a failing recorder never masks the error', async () => {
  const rows = [];
  assert.equal(await recordIfThrows(Promise.resolve('ok'), { calls: 4 }, (r) => rows.push(r)), 'ok');
  await assert.rejects(recordIfThrows(Promise.reject(new Error('early')), {}, (r) => rows.push(r)), /early/);
  assert.deepEqual(rows, []);
  const boom = new Error('real');
  await assert.rejects(recordIfThrows(Promise.reject(boom), { calls: 1 }, () => { throw new Error('recorder broke'); }), (e) => e === boom);
  await assert.rejects(recordIfThrows(Promise.reject(boom), { calls: 1 }, null), (e) => e === boom);
});
