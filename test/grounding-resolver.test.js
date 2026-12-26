'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { resolveGrounding } = require('../src/grounding-resolver.js');

test('kind adhoc returns promptContext.rawText as content', () => {
  const out = resolveGrounding({ kind: 'adhoc', promptContext: { rawText: 'X' } });
  assert.deepStrictEqual(out, { source: 'promptContext.rawText', content: 'X' });
});

test('domain adhoc returns promptContext.rawText as content', () => {
  const out = resolveGrounding({ domain: 'adhoc', kind: 'friction', promptContext: { rawText: 'X' } });
  assert.deepStrictEqual(out, { source: 'promptContext.rawText', content: 'X' });
});

test('unknown kind throws and names the kind', () => {
  assert.throws(
    () => resolveGrounding({ kind: 'friction', domain: 'friction', promptContext: { rawText: 'X' } }),
    /unknown kind "friction"/
  );
});

test('missing rawText throws', () => {
  assert.throws(
    () => resolveGrounding({ kind: 'adhoc', promptContext: {} }),
    /rawText is missing or empty/
  );
});

test('non-string rawText throws', () => {
  assert.throws(
    () => resolveGrounding({ kind: 'adhoc', promptContext: { rawText: 42 } }),
    /must be a string/
  );
});
