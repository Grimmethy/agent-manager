'use strict';

// task-detail-modal.js must not throw at load when nc-reasons.js is missing or loaded late. It falls back to an
// empty list and logs an error naming nc-reasons.js. With the list loaded first it shares that same array.
//
// Run: node --test python/dashboard/static/js/task-detail-modal-load.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const JS = __dirname;
const MODAL = fs.readFileSync(path.join(JS, 'task-detail-modal.js'), 'utf8');
const NC_REASONS = fs.readFileSync(path.join(JS, 'nc-reasons.js'), 'utf8');

function load(withList) {
  const errors = [];
  const ctx = { console: { error: (...a) => errors.push(a.join(' ')), log() {} } };
  vm.createContext(ctx);
  if (withList) vm.runInContext(NC_REASONS, ctx);
  vm.runInContext(MODAL, ctx);
  return { ctx, errors };
}

test('without nc-reasons.js: loads without throwing, logs an error naming nc-reasons.js, falls back to []', () => {
  const { ctx, errors } = load(false);
  assert.deepEqual([...ctx.NC_DESIGN_DECISION_REASONS], []);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /nc-reasons\.js/);
});

test('with nc-reasons.js loaded first: the alias is the same array and nothing is logged', () => {
  const { ctx, errors } = load(true);
  assert.equal(ctx.NC_DESIGN_DECISION_REASONS, ctx.DESIGN_DECISION_REASONS);
  assert.ok(ctx.NC_DESIGN_DECISION_REASONS.includes('design-decision'));
  assert.deepEqual(errors, []);
});
