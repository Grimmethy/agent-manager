'use strict';

// Must-not fixtures: each sampled clean merge diff must produce zero overlap findings
// (the only path that can block is overlaps.length > 0 with AGENT_MANAGER_REVIEW_OVERLAP_CHECK=block).
// The git stub answers no refs and never touches a real repository.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { findContentOverlap, summariseContentOverlap } = require('../src/review-content-overlap.js');

const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'review-contracts');

const stubGit = (args) => {
  if (args[0] === 'for-each-ref') return '';
  throw new Error('stub: no repository access in this test');
};

for (let i = 1; i <= 10; i++) {
  const name = `clean-${String(i).padStart(2, '0')}.diff`;
  test(`${name} produces no blocking overlap`, () => {
    const rawDiff = fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');
    const result = findContentOverlap({ rawDiff, repoRoot: '.', baseRef: 'base', git: stubGit });
    const summary = summariseContentOverlap(result);
    console.log(`advisory count ${name}: ${summary.total}`);
    assert.deepEqual(result.overlaps, []);
  });
}
