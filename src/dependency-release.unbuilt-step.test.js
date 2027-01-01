const test = require('node:test');
const assert = require('node:assert');
const { defaultReleaseSignals } = require('./dependency-release.js');

const step = (stages) => ({ stacked: { branch: 'agent/x' }, history: stages.map((stage) => ({ stage })) });

test('an archived step that never applied releases nothing', () => {
  assert.strictEqual(defaultReleaseSignals(step(['draft-done', 'archived'])), false);
});

test('an applied step still releases, also when archived later', () => {
  assert.strictEqual(defaultReleaseSignals(step(['applied'])), true);
  assert.strictEqual(defaultReleaseSignals(step(['applied', 'archived'])), true);
  assert.strictEqual(defaultReleaseSignals(step(['draft-done'])), true);
});
