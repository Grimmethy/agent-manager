'use strict';

// Guard for the candidate-fulfillment facade's export graph (AC-185). Asserts the exported
// key set and that each grounding helper is the SAME function object as the one owned by
// its src/sdk/lib/ module, so a later edit that wraps or copies a helper fails here.

const test = require('node:test');
const assert = require('node:assert');

const facade = require('../src/sdk/candidate-fulfillment.js');
const candidateDocs = require('../src/candidate-docs.js');
const fuzzy = require('../src/sdk/lib/fuzzy-matching.js');
const fileGrounding = require('../src/sdk/lib/file-grounding.js');
const docParsing = require('../src/sdk/lib/candidate-doc-parsing.js');

const EXPLICIT_KEYS = [
  'nextCandidateFulfillmentTask',
  'validateCitationBeforeFiling',
  'validatePathsBeforeFiling',
  'snippetMissingFrom',
  'windowFetchedFileContent',
  'findFuzzyMatch',
  'windowAroundIndex',
  'collectAnchorHits',
  'snippetFromSection',
  'quotedSymbolsFromSection',
  'MAX_FETCHED_FILE_CHARS',
  'MAX_ARCH_REVIEW_TASK_CHARS',
];

test('facade exports exactly the candidate-docs keys plus the named helpers', () => {
  const expected = [...new Set([...Object.keys(candidateDocs), ...EXPLICIT_KEYS])].sort();
  assert.deepStrictEqual(Object.keys(facade).sort(), expected);
});

test('grounding helpers are identical to their owning lib module exports', () => {
  assert.strictEqual(facade.findFuzzyMatch, fuzzy.findFuzzyMatch);
  assert.strictEqual(facade.windowAroundIndex, fuzzy.windowAroundIndex);
  assert.strictEqual(facade.collectAnchorHits, fileGrounding.collectAnchorHits);
  assert.strictEqual(facade.windowFetchedFileContent, fileGrounding.windowFetchedFileContent);
  assert.strictEqual(facade.snippetMissingFrom, fileGrounding.snippetMissingFrom);
  assert.strictEqual(facade.snippetFromSection, docParsing.snippetFromSection);
  assert.strictEqual(facade.quotedSymbolsFromSection, docParsing.quotedSymbolsFromSection);
});
