'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { reviewBuiltStatus } = require('../src/review-built-status');

const FIXTURES_DIR = path.join(__dirname, 'fixtures', 'ff-18');

test('FF-18 replay: blocks with points 2-6 missing', () => {
  const taskText = fs.readFileSync(path.join(FIXTURES_DIR, 'task.txt'), 'utf8');
  const diff = fs.readFileSync(path.join(FIXTURES_DIR, 'diff.patch'), 'utf8');
  
  const res = reviewBuiltStatus({ taskText, diff });
  
  assert.equal(res.status, 'blocked');
  assert.ok(res.missingPoints.length >= 5, `Expected at least 5 missing points, got ${res.missingPoints.length}`);
  
  const missingIndexes = res.missingPoints.map((p) => p.index).filter((i) => i != null);
  assert.deepEqual(missingIndexes.sort((a, b) => a - b), [2, 3, 4, 5, 6]);
  
  // Point 1 should NOT be in missingPoints (it's "built" because the registration endpoint exists)
  const point1Missing = res.missingPoints.find((p) => p.index === 1);
  assert.equal(point1Missing, undefined, 'Point 1 should not be missing');
});
