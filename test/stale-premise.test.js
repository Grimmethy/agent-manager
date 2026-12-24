'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { buildStalePremiseReport } = require('../src/stale-premise.js');

test('no missing paths: empty report and ground is never called', () => {
  let groundCalls = 0;
  const report = buildStalePremiseReport({
    citedPaths: ['src/a.js', 'src/b.js'],
    exists: () => true,
    ground: () => {
      groundCalls += 1;
      return 'nowhere';
    },
  });
  assert.deepStrictEqual(report.missing, []);
  assert.deepStrictEqual(report.grounded, []);
  assert.strictEqual(report.text, '');
  assert.strictEqual(groundCalls, 0);
});

test('one missing path with a grounding result: reported with its location', () => {
  const report = buildStalePremiseReport({
    citedPaths: ['src/old.js', 'src/present.js'],
    exists: (p) => p !== 'src/old.js',
    ground: (p) => (p === 'src/old.js' ? 'lib/old.js' : null),
  });
  assert.deepStrictEqual(report.missing, ['src/old.js']);
  assert.deepStrictEqual(report.grounded, [{ path: 'src/old.js', location: 'lib/old.js' }]);
  assert.ok(report.text.includes('lib/old.js'), `text should name the location: ${report.text}`);
  assert.ok(!report.text.includes('not found'), `grounded path should not read not found: ${report.text}`);
});

test('one missing path with no grounding result: reported as not found', () => {
  const report = buildStalePremiseReport({
    citedPaths: ['src/gone.js'],
    exists: () => false,
    ground: () => null,
  });
  assert.deepStrictEqual(report.missing, ['src/gone.js']);
  assert.deepStrictEqual(report.grounded, [{ path: 'src/gone.js', location: null }]);
  assert.ok(report.text.includes('not found'), `text should say not found: ${report.text}`);
});
