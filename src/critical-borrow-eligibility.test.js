'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { canLaneTakeCritical } = require('./critical-borrow-eligibility.js');

test('taskClass listed in the lane allowlist is eligible', () => {
  assert.equal(canLaneTakeCritical(['ui_conformance', 'adhoc'], { taskClass: 'adhoc' }), true);
});

test('taskClass not in the lane allowlist is not eligible', () => {
  assert.equal(canLaneTakeCritical(['ui_conformance'], { taskClass: 'adhoc' }), false);
});

test('slot with no taskClass is eligible for any lane class array', () => {
  assert.equal(canLaneTakeCritical(['ui_conformance'], {}), true);
  assert.equal(canLaneTakeCritical([], { taskClass: undefined }), true);
  assert.equal(canLaneTakeCritical(['ui_conformance'], { taskClass: null }), true);
  assert.equal(canLaneTakeCritical(['ui_conformance'], { taskClass: '' }), true);
  assert.equal(canLaneTakeCritical(['ui_conformance'], null), true);
});

test('lane with no allowlist (not an array) claims any task', () => {
  assert.equal(canLaneTakeCritical(null, { taskClass: 'adhoc' }), true);
});
