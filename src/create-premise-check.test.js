'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { checkCreatePremise } = require('./create-premise-check.js');

function stubBase(paths) {
  const set = new Set(paths);
  const calls = [];
  const fn = (base, p) => { calls.push([base, p]); return set.has(p); };
  fn.calls = calls;
  return fn;
}

test('create of an existing file gives ok:false with a reason', () => {
  const baseHasFile = stubBase(['src/review-inert.js']);
  const r = checkCreatePremise({ mode: 'create', file: 'src/review-inert.js' }, { baseHasFile });
  assert.equal(r.ok, false);
  assert.equal(typeof r.reason, 'string');
  assert.match(r.reason, /src\/review-inert\.js/);
  assert.deepEqual(baseHasFile.calls, [['HEAD', 'src/review-inert.js']]);
});

test('create of a genuinely new file gives ok:true', () => {
  const baseHasFile = stubBase(['src/review-inert.js']);
  const r = checkCreatePremise({ mode: 'create', file: 'src/create-premise-check.js' }, { baseHasFile });
  assert.deepEqual(r, { ok: true });
  assert.equal(baseHasFile.calls.length, 1);
});

test('a non-create piece is untouched and never checks the base', () => {
  const baseHasFile = stubBase(['src/review-inert.js']);
  const r = checkCreatePremise({ mode: 'edit', file: 'src/review-inert.js' }, { baseHasFile });
  assert.deepEqual(r, { ok: true });
  assert.equal(baseHasFile.calls.length, 0);
});
