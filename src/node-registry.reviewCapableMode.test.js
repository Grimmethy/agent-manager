'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { reviewCapableMode } = require('./node-registry.js');

function withWarnCounter(fn) {
  const orig = console.warn;
  const calls = [];
  console.warn = (...args) => calls.push(args.join(' '));
  try { return { result: fn(), calls }; } finally { console.warn = orig; }
}

const reg = (value) => ({ 'node-a': { id: 'node-a', capabilities: value === undefined ? {} : { reviewCapable: value } } });

test('absent record gives off silently', () => {
  const { result, calls } = withWarnCounter(() => reviewCapableMode({}, 'node-a'));
  assert.equal(result, 'off');
  assert.equal(calls.length, 0);
});

test('absent reviewCapable gives off silently', () => {
  const { result, calls } = withWarnCounter(() => reviewCapableMode(reg(undefined), 'node-a'));
  assert.equal(result, 'off');
  assert.equal(calls.length, 0);
});

test("'false' gives off silently", () => {
  const { result, calls } = withWarnCounter(() => reviewCapableMode(reg('false'), 'node-a'));
  assert.equal(result, 'off');
  assert.equal(calls.length, 0);
});

test("'shadow' and 'true' give shadow", () => {
  assert.equal(reviewCapableMode(reg('shadow'), 'node-a'), 'shadow');
  assert.equal(reviewCapableMode(reg('true'), 'node-a'), 'shadow');
});

test('an unknown value gives off and logs exactly one line', () => {
  const { result, calls } = withWarnCounter(() => reviewCapableMode(reg('maybe'), 'node-a'));
  assert.equal(result, 'off');
  assert.equal(calls.length, 1);
  assert.match(calls[0], /node-a/);
});

test('calling the accessor does not change the registry record', () => {
  const registry = reg('shadow');
  const before = JSON.stringify(registry);
  reviewCapableMode(registry, 'node-a');
  reviewCapableMode(registry, 'missing');
  assert.equal(JSON.stringify(registry), before);
});
