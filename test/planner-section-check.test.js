'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { REQUIRED_PLAN_SECTIONS, checkRequiredSections } = require('../src/planner-section-check.js');

const WITH_PRINCIPLES = '# Plan\n\nSome intro.\n\n## Principles\nP-1: be careful.\n\n## Steps\n1. do it\n';
const WITHOUT_PRINCIPLES = '# Plan\n\n## Steps\n1. do it\n';

test('plan containing ## Principles passes with no missing headings', () => {
  const r = checkRequiredSections(WITH_PRINCIPLES, REQUIRED_PLAN_SECTIONS);
  assert.deepEqual(r, { ok: true, missing: [] });
});

test('plan without ## Principles fails and reports it missing', () => {
  const r = checkRequiredSections(WITHOUT_PRINCIPLES, REQUIRED_PLAN_SECTIONS);
  assert.equal(r.ok, false);
  assert.deepEqual(r.missing, ['## Principles']);
});

test('trailing spaces are ignored when matching the heading', () => {
  const r = checkRequiredSections('## Principles   \nbody\n', REQUIRED_PLAN_SECTIONS);
  assert.deepEqual(r, { ok: true, missing: [] });
});

test('heading match is case-insensitive (lowercase ## principles passes)', () => {
  const r = checkRequiredSections('## principles\nbody\n', REQUIRED_PLAN_SECTIONS);
  assert.deepEqual(r, { ok: true, missing: [] });
});

test('CRLF line endings are handled when matching the heading', () => {
  const r = checkRequiredSections('intro\r\n## Principles\r\nbody\r\n', REQUIRED_PLAN_SECTIONS);
  assert.deepEqual(r, { ok: true, missing: [] });
});

test('a heading with extra text does not match', () => {
  const r = checkRequiredSections('## Principles extra\n### Principles\n', REQUIRED_PLAN_SECTIONS);
  assert.equal(r.ok, false);
  assert.deepEqual(r.missing, ['## Principles']);
});

test('empty requiredHeadings returns ok with nothing missing', () => {
  assert.deepEqual(checkRequiredSections(WITHOUT_PRINCIPLES, []), { ok: true, missing: [] });
});

test('non-string planText throws TypeError', () => {
  assert.throws(() => checkRequiredSections(null, REQUIRED_PLAN_SECTIONS), TypeError);
});

test('REQUIRED_PLAN_SECTIONS deep-equals ["## Principles"]', () => {
  assert.deepEqual(REQUIRED_PLAN_SECTIONS, ['## Principles']);
});
