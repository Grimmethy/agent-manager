'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { checkNextSteps } = require('./next-step-check.js');

test('missing Files path absent from base yields a finding naming it', () => {
  const findings = checkNextSteps({
    mergedTask: 'M',
    openTasks: [{ id: 'B', dependsOn: ['M'], rawText: 'Files: src/missing.js' }],
    chainOrder: ['B'],
    baseHas: () => false,
    readBaseFile: () => '',
  });
  assert.strictEqual(findings.length, 1);
  assert.match(findings[0], /src\/missing\.js/);
});

test('a path marked (new) is not reported as absent', () => {
  const findings = checkNextSteps({
    mergedTask: 'M',
    openTasks: [{ id: 'B', dependsOn: ['M'], rawText: 'Files: src/fresh.js (new)' }],
    chainOrder: ['B'],
    baseHas: () => false,
    readBaseFile: () => '',
  });
  assert.deepStrictEqual(findings, []);
});

test('an earlier unmerged chain step yields a finding naming it', () => {
  const findings = checkNextSteps({
    mergedTask: 'M',
    openTasks: [
      { id: 'B', dependsOn: ['M'], rawText: 'Files: src/b.js' },
      { id: 'A', dependsOn: [], rawText: '' },
    ],
    chainOrder: ['A', 'B'],
    baseHas: () => true,
    readBaseFile: () => '',
  });
  assert.strictEqual(findings.length, 1);
  assert.match(findings[0], /\bA\b/);
});

test('a base test file calling an exported function, not on the Files line, is reported', () => {
  const files = {
    'src/x.js': 'module.exports = { foo };',
    'src/x.test.js': "const { foo } = require('./x.js');\ntest('t', () => { foo(); });",
  };
  const findings = checkNextSteps({
    mergedTask: 'M',
    openTasks: [{ id: 'B', dependsOn: ['M'], rawText: 'Files: src/x.js' }],
    chainOrder: ['B'],
    baseHas: () => true,
    readBaseFile: (p) => files[p] || '',
  });
  assert.strictEqual(findings.length, 1);
  assert.match(findings[0], /src\/x\.test\.js/);
});

test('a dependent with everything present, merged and named yields an empty array', () => {
  const files = {
    'src/x.js': 'module.exports = { foo };',
    'src/x.test.js': "const { foo } = require('./x.js');\ntest('t', () => { foo(); });",
  };
  const findings = checkNextSteps({
    mergedTask: 'M',
    openTasks: [{ id: 'B', dependsOn: ['M'], rawText: 'Files: src/x.js, src/x.test.js' }],
    chainOrder: ['B'],
    baseHas: () => true,
    readBaseFile: (p) => files[p] || '',
  });
  assert.deepStrictEqual(findings, []);
});
