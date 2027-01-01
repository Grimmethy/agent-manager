'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { pass, fail, skip, isCounted, Gate } = require('../src/gates/verdict.js');

const FIELDS = {
  severity: 'high',
  weight: 2,
  category: 'grounding',
  remediation: 'cite a real path',
};

function gate(overrides) {
  const g = new Gate({ id: 'demo-gate', ...FIELDS });
  Object.assign(g, overrides || {});
  return g;
}

test('pass record from Gate.run carries the gate id, severity, weight, category and remediation', () => {
  const g = gate({
    check() {
      return { ok: true };
    },
  });
  const r = g.run({});
  assert.equal(r.status, 'pass');
  assert.equal(r.id, 'demo-gate');
  assert.equal(r.severity, 'high');
  assert.equal(r.weight, 2);
  assert.equal(r.category, 'grounding');
  assert.equal(r.remediation, 'cite a real path');
  assert.equal(isCounted(r), true);
});

test('a check returning ok:false yields a counted fail with its reason', () => {
  const g = gate({
    check() {
      return { ok: false, reason: 'no cited path' };
    },
  });
  const r = g.run({});
  assert.equal(r.status, 'fail');
  assert.equal(r.reason, 'no cited path');
  assert.equal(r.severity, 'high');
  assert.equal(isCounted(r), true);
});

test('a gate whose appliesTo returns false yields skipped, and isCounted is false', () => {
  let checked = false;
  const g = gate({
    appliesTo() {
      return false;
    },
    check() {
      checked = true;
      return { ok: true };
    },
  });
  const r = g.run({});
  assert.equal(r.status, 'skipped');
  assert.equal(r.id, 'demo-gate');
  assert.equal(isCounted(r), false);
  assert.equal(checked, false, 'check must not run for an inapplicable gate');
});

test('a gate whose check throws yields fail with the thrown message in reason', () => {
  const g = gate({
    check() {
      throw new Error('boom: grep failed');
    },
  });
  const r = g.run({});
  assert.equal(r.status, 'fail');
  assert.equal(r.reason, 'boom: grep failed');
  assert.equal(isCounted(r), true);
});

test('the base Gate.check throws until overridden, so run reports a fail', () => {
  const r = new Gate({ id: 'bare' }).run({});
  assert.equal(r.status, 'fail');
  assert.match(r.reason, /check\(\) is not implemented/);
});

test('pass, fail and skip helpers build records with the given status', () => {
  assert.equal(pass('a', FIELDS).status, 'pass');
  assert.equal(fail('a', FIELDS).status, 'fail');
  assert.equal(skip('a', FIELDS).status, 'skipped');
  assert.equal(isCounted(pass('a')), true);
  assert.equal(isCounted(fail('a')), true);
  assert.equal(isCounted(skip('a')), false);
});
