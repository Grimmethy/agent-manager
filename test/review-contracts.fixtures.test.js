'use strict';
// Tests for src/review-contracts.js against its four fixture diffs and two synthetic diffs.
// Run with: node --test test/review-contracts.fixtures.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { checkContracts } = require('../src/review-contracts.js');

const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'review-contracts');
const fixture = (name) => fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');

function synthDiff(addedLine) {
  return [
    'diff --git a/src/synth.js b/src/synth.js',
    '--- a/src/synth.js',
    '+++ b/src/synth.js',
    '@@ -1,4 +1,4 @@ function buildCfg() {',
    '   const cfg = {',
    '-  length: 3,',
    '+  width: 3,',
    '   };',
    addedLine,
    '',
  ].join('\n');
}

test('an empty diff returns both arrays empty', () => {
  assert.deepEqual(checkContracts({ baseRef: 'HEAD', diffText: '' }), { advisory: [], blocking: [] });
});

test('flag-staleness-null.diff yields at least one blocking entry', () => {
  const r = checkContracts({ baseRef: 'HEAD', diffText: fixture('flag-staleness-null.diff') });
  assert.ok(r.blocking.length >= 1, JSON.stringify(r.blocking));
});

for (const name of ['flag-checkfilepaths-param.diff', 'flag-hub0111-editmode.diff', 'flag-reviewinconclusive-stamp.diff']) {
  test(name + ' yields zero blocking entries and at least one advisory', () => {
    const r = checkContracts({ baseRef: 'HEAD', diffText: fixture(name) });
    assert.equal(r.blocking.length, 0, JSON.stringify(r.blocking));
    assert.ok(r.advisory.length >= 1, 'expected an advisory entry');
  });
}

test('a caller dereferencing a removed field on an if( line is blocking', () => {
  const r = checkContracts({ baseRef: 'HEAD', diffText: synthDiff('+  if (ready) report = cfg.length;') });
  assert.ok(r.blocking.length >= 1, JSON.stringify(r.blocking));
  assert.equal(r.blocking[0].field, 'length');
});

test('a guarded dereference of a removed field gives a guard-accepted advisory, not a blocking entry', () => {
  const r = checkContracts({ baseRef: 'HEAD', diffText: synthDiff('+  if (cfg && cfg.length) report = 1;') });
  assert.equal(r.blocking.length, 0, JSON.stringify(r.blocking));
  assert.ok(r.advisory.some(e => e.kind === 'guard-accepted'), JSON.stringify(r.advisory));
});
