'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { hasDecomposeContext, getDecomposePieces } = require('./decompose-context.js');

test('hasDecomposeContext is true when promptContext.decomposedFrom is set', () => {
  assert.strictEqual(hasDecomposeContext({ promptContext: { decomposedFrom: { pieces: [] } } }), true);
});

test('hasDecomposeContext is true when rescopedFromDecompose is set to any truthy value', () => {
  assert.strictEqual(hasDecomposeContext({ rescopedFromDecompose: true }), true);
  assert.strictEqual(hasDecomposeContext({ rescopedFromDecompose: 'yes' }), true);
});

test('hasDecomposeContext is false with neither marker, no promptContext, or null/undefined task', () => {
  assert.strictEqual(hasDecomposeContext({ promptContext: {} }), false);
  assert.strictEqual(hasDecomposeContext({}), false);
  assert.strictEqual(hasDecomposeContext(null), false);
  assert.strictEqual(hasDecomposeContext(undefined), false);
});

test('getDecomposePieces returns the pieces array when present', () => {
  const pieces = [{ scopeLines: ['a.js'] }];
  assert.strictEqual(getDecomposePieces({ promptContext: { decomposedFrom: { pieces } } }), pieces);
});

test('getDecomposePieces returns [] when promptContext, decomposedFrom or pieces is missing, or task is null/undefined', () => {
  assert.deepStrictEqual(getDecomposePieces({}), []);
  assert.deepStrictEqual(getDecomposePieces({ promptContext: {} }), []);
  assert.deepStrictEqual(getDecomposePieces({ promptContext: { decomposedFrom: {} } }), []);
  assert.deepStrictEqual(getDecomposePieces(null), []);
  assert.deepStrictEqual(getDecomposePieces(undefined), []);
});
