'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { matchCitedValue } = require('../src/grounding-match.js');

function noFullSource() {
  throw new Error('readFullSource should not have been called');
}

test('a value verbatim in windowText is found via window, without reading the full source', () => {
  let calls = 0;
  const result = matchCitedValue({
    citedValue: 'MAX_ATTEMPTS',
    windowText: 'const MAX_ATTEMPTS = 3;',
    readFullSource: () => { calls++; return ''; },
  });
  assert.equal(result.found, true);
  assert.equal(result.matchedVia, 'window');
  assert.equal(typeof result.location, 'string');
  assert.equal(calls, 0);
});

test('a value present only in the full source is found via full-source', () => {
  let calls = 0;
  const result = matchCitedValue({
    citedValue: 'RETRY_LIMIT',
    windowText: 'unrelated window text',
    readFullSource: () => { calls++; return 'const RETRY_LIMIT = 5;'; },
  });
  assert.equal(result.found, true);
  assert.equal(result.matchedVia, 'full-source');
  assert.notEqual(result.location, null);
  assert.equal(calls, 1);
});

test('MAX_ATTEMPT does not match a source containing only MAX_ATTEMPTS (window and full source)', () => {
  const result = matchCitedValue({
    citedValue: 'MAX_ATTEMPT',
    windowText: 'const MAX_ATTEMPTS = 3;',
    readFullSource: () => 'const MAX_ATTEMPTS = 3;',
  });
  assert.equal(result.found, false);
  assert.equal(result.matchedVia, 'none');
  assert.equal(result.location, null);
});

test('MAX_ATTEMPTS followed by a comma is found', () => {
  const result = matchCitedValue({
    citedValue: 'MAX_ATTEMPTS',
    windowText: 'retries: MAX_ATTEMPTS, then give up',
    readFullSource: noFullSource,
  });
  assert.equal(result.found, true);
  assert.equal(result.matchedVia, 'window');
});

test('MAX_ATTEMPTS followed by a period is found', () => {
  const result = matchCitedValue({
    citedValue: 'MAX_ATTEMPTS',
    windowText: 'see MAX_ATTEMPTS.',
    readFullSource: noFullSource,
  });
  assert.equal(result.found, true);
  assert.equal(result.matchedVia, 'window');
});

test('matching is case-insensitive', () => {
  const result = matchCitedValue({
    citedValue: 'MAX_ATTEMPTS',
    windowText: 'const max_attempts = 3;',
    readFullSource: noFullSource,
  });
  assert.equal(result.found, true);
  assert.equal(result.matchedVia, 'window');
});

test('a value absent from both window and full source is not found, and the reason names the value', () => {
  const result = matchCitedValue({
    citedValue: 'NO_SUCH_THING',
    windowText: 'nothing relevant here',
    readFullSource: () => 'still nothing relevant',
  });
  assert.equal(result.found, false);
  assert.equal(result.matchedVia, 'none');
  assert.equal(result.location, null);
  assert.ok(result.reason.includes('NO_SUCH_THING'));
});

test('a readFullSource that throws propagates the error', () => {
  assert.throws(
    () => matchCitedValue({
      citedValue: 'ABSENT_VALUE',
      windowText: 'nothing',
      readFullSource: () => { throw new Error('boom'); },
    }),
    /boom/,
  );
});
