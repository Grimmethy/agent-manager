'use strict';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const {
  registerDomainApply,
  getDomainApply,
  unregisterDomainApply,
  clearDomainApplyRegistry,
} = require('../src/domain-apply-route.js');

beforeEach(() => clearDomainApplyRegistry());

const fnA = () => ({});
const fnB = () => ({});

test('unregistering a registered domain returns true and getDomainApply returns null', () => {
  registerDomainApply('dom_a', fnA);
  assert.equal(unregisterDomainApply('dom_a'), true);
  assert.equal(getDomainApply('dom_a'), null);
});

test('unregistering an unknown domain returns false', () => {
  assert.equal(unregisterDomainApply('never_registered'), false);
});

test('re-registering a domain after unregistering works', () => {
  registerDomainApply('dom_a', fnA);
  unregisterDomainApply('dom_a');
  registerDomainApply('dom_a', fnB);
  assert.equal(getDomainApply('dom_a'), fnB);
});

test('unregistering one domain leaves other registered domains unaffected', () => {
  registerDomainApply('dom_a', fnA);
  registerDomainApply('dom_b', fnB);
  assert.equal(unregisterDomainApply('dom_a'), true);
  assert.equal(getDomainApply('dom_b'), fnB);
});

test('unregisterDomainApply rejects an invalid domain', () => {
  assert.throws(() => unregisterDomainApply(''), /unregisterDomainApply: domain must be a non-empty string/);
  assert.throws(() => unregisterDomainApply(42), /unregisterDomainApply: domain must be a non-empty string/);
});
