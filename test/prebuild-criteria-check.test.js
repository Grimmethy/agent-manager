'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { checkDraftBeforeBuild } = require('../src/prebuild-criteria-check.js');

// In-memory fixtures only.
const CLEAN_PLAN = {
  text: '## Principles\nP-4: a malformed input is rejected, not thrown.\n\nCRITERIA:\n- Given valid input, returns an empty array.\n',
};
const CLEAN_DRAFT = {
  text: 'Run `node --test test/prebuild-criteria-check.test.js` and confirm it passes.',
};

function categoriesOf(rejections) {
  return rejections.map((r) => r.category);
}

function assertOneRejection(rejections, category) {
  assert.deepEqual(categoriesOf(rejections), [category]);
  assert.equal(typeof rejections[0].reason, 'string');
  assert.ok(rejections[0].reason.length > 0, 'reason must be non-empty');
}

test('a clean draft and plan pass with no rejections', () => {
  assert.deepEqual(checkDraftBeforeBuild(CLEAN_DRAFT, CLEAN_PLAN), []);
});

test('whole-suite: a draft asking to run the full test suite is rejected', () => {
  const draft = { text: 'Run the full test suite before pushing.' };
  assertOneRejection(checkDraftBeforeBuild(draft, CLEAN_PLAN), 'whole-suite');
});

test('whole-suite: a targeted test file run is not rejected', () => {
  assert.deepEqual(checkDraftBeforeBuild(CLEAN_DRAFT, CLEAN_PLAN), []);
});

test('live-only: a draft verified only in a browser on localhost is rejected', () => {
  const draft = { text: 'Open http://localhost:3000 in a browser and click Save.' };
  assertOneRejection(checkDraftBeforeBuild(draft, CLEAN_PLAN), 'live-only');
});

test('live-only: a browser check that also names a local test file is not rejected', () => {
  const draft = { text: 'Open localhost in a browser, and run node --test test/prebuild-criteria-check.test.js.' };
  assert.deepEqual(checkDraftBeforeBuild(draft, CLEAN_PLAN), []);
});

test('contradicts-acceptance: a draft negating a criterion is rejected', () => {
  const draft = { text: 'The change does not return an empty array for valid input.' };
  assertOneRejection(checkDraftBeforeBuild(draft, CLEAN_PLAN), 'contradicts-acceptance');
});

test('contradicts-acceptance: a draft that agrees with the criterion is not rejected', () => {
  const draft = { text: 'The change returns an empty array for valid input.' };
  assert.deepEqual(checkDraftBeforeBuild(draft, CLEAN_PLAN), []);
});

test('missing-p4: a plan with no P-4 line is rejected', () => {
  const plan = { text: '## Principles\nP-2: use JavaScript.\n\nCRITERIA:\n- Given valid input, returns an empty array.\n' };
  assertOneRejection(checkDraftBeforeBuild(CLEAN_DRAFT, plan), 'missing-p4');
});

test('missing-p4: a plan with no Principles section is rejected', () => {
  const plan = { text: 'P-4: a malformed input is rejected.\n\nCRITERIA:\n- Given valid input, returns an empty array.\n' };
  assertOneRejection(checkDraftBeforeBuild(CLEAN_DRAFT, plan), 'missing-p4');
});

test('each defect kind yields one rejection when several apply at once', () => {
  const draft = { text: 'Run the whole test suite. Open localhost in a browser. The change does not return an empty array.' };
  const plan = { text: 'CRITERIA:\n- Given valid input, returns an empty array.\n' };
  assert.deepEqual(
    categoriesOf(checkDraftBeforeBuild(draft, plan)),
    ['whole-suite', 'live-only', 'contradicts-acceptance', 'missing-p4'],
  );
});

test('malformed input returns a malformed-draft rejection instead of throwing', () => {
  for (const bad of [null, 'a string', 5]) {
    assert.deepEqual(categoriesOf(checkDraftBeforeBuild(bad, CLEAN_PLAN)), ['malformed-draft'], `draft=${String(bad)}`);
    assert.deepEqual(categoriesOf(checkDraftBeforeBuild(CLEAN_DRAFT, bad)), ['malformed-draft'], `plan=${String(bad)}`);
  }
});

test('a draft whose text is not a string is a malformed-draft rejection', () => {
  assertOneRejection(checkDraftBeforeBuild({ text: 42 }, CLEAN_PLAN), 'malformed-draft');
});
