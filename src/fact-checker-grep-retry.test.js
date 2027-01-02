'use strict';
// P-2: covers only the slow-lookup retry of grepLiteralInRepoDetail in fact-checker.js.
const test = require('node:test');
const assert = require('node:assert');
const { grepLiteralInRepoDetail } = require('./fact-checker.js');

const fail = (code, status) => Object.assign(new Error('x'), { code, status, signal: code ? 'SIGTERM' : null });
function fakeRun(...results) {
  const timeouts = [];
  const run = (cmd, args, opts) => { timeouts.push(opts.timeout); const r = results.shift(); if (r) throw r; };
  return { run, timeouts };
}

test('a lookup that times out is asked again with longer, and its answer counts', () => {
  const f = fakeRun(fail('ETIMEDOUT'), null);
  assert.strictEqual(grepLiteralInRepoDetail('A_B', '/r', f.run).found, true);
  assert.deepStrictEqual(f.timeouts, [15000, 90000]);
});
test('a plain no-match is not asked again', () => {
  const f = fakeRun(fail(undefined, 1));
  assert.strictEqual(grepLiteralInRepoDetail('A_B', '/r', f.run).outcome, 'no-match');
  assert.deepStrictEqual(f.timeouts, [15000]);
});
test('long retries are limited per process, and a failed lookup never counts as found', () => {
  let last;
  for (let i = 0; i < 6; i += 1) {
    last = fakeRun(fail('ETIMEDOUT'), fail('ETIMEDOUT'));
    const r = grepLiteralInRepoDetail('A_B', '/r', last.run);
    assert.strictEqual(r.found, false);
    assert.strictEqual(r.outcome, 'git-error');
  }
  assert.deepStrictEqual(last.timeouts, [15000]);
});
