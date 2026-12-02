// Structural check for the discovery move: the three discovery functions live in
// lib/discovery.js and no longer in analytics-and-discovery.js.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const jsDir = path.join(__dirname, '..');
const libSrc = fs.readFileSync(path.join(jsDir, 'lib', 'discovery.js'), 'utf8');
const tplSrc = fs.readFileSync(path.join(jsDir, 'analytics-and-discovery.js'), 'utf8');
const NAMES = ['renderDiscoveryTab', 'openDiscoveryCandidate', 'openJobLog'];

function countDecl(src, name) {
  const re = new RegExp(`^(async )?function ${name}\\b`, 'gm');
  return (src.match(re) || []).length;
}

for (const name of NAMES) {
  test(`lib/discovery.js declares ${name} exactly once`, () => {
    assert.strictEqual(countDecl(libSrc, name), 1);
  });
  test(`analytics-and-discovery.js no longer declares ${name}`, () => {
    assert.strictEqual(countDecl(tplSrc, name), 0);
  });
}

test('analytics-and-discovery.js still declares renderReportMarkdown', () => {
  assert.strictEqual(countDecl(tplSrc, 'renderReportMarkdown'), 1);
});

test('lib/discovery.js has no top-level import or export', () => {
  assert.strictEqual((libSrc.match(/^(import|export)\s/gm) || []).length, 0);
});
