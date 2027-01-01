'use strict';

// classifySplitMention is not exported from src/fact-checker.js, so these tests call it through the exported extractSplitCreateTargets.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { extractSplitCreateTargets } = require('./fact-checker.js');

test('classifySplitMention (via extractSplitCreateTargets): a create wording marks the path as a create target', () => {
  const task = {
    adhocResolution: 'decompose',
    candidateSplitProposals: ['Create src/new-helper.js exporting one function.'],
  };
  const targets = extractSplitCreateTargets(task);
  assert.equal(targets.has('src/new-helper.js'), true);
});

test('classifySplitMention (via extractSplitCreateTargets): a non-create wording leaves the path out of the create targets', () => {
  const task = {
    adhocResolution: 'decompose',
    candidateSplitProposals: ['Update src/existing.js to add a helper.'],
  };
  const targets = extractSplitCreateTargets(task);
  assert.equal(targets.has('src/existing.js'), false);
  assert.equal(targets.size, 0);
});
