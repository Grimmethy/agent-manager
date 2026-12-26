'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { isNamedServiceUrl } = require('./fact-checker-urls.js');

test('isNamedServiceUrl is true when the domain root is named in the source text', () => {
  assert.equal(isNamedServiceUrl('https://stripe.com/docs', 'We use Stripe for billing'), true);
});

test('isNamedServiceUrl is false for a domain root shorter than 3 characters', () => {
  assert.equal(isNamedServiceUrl('https://ab.io', 'ab is mentioned here'), false);
});

test('isNamedServiceUrl is false when the root is only a substring without a word boundary', () => {
  assert.equal(isNamedServiceUrl('https://stripe.com', 'stripeish tooling'), false);
});

test('isNamedServiceUrl is false for an unparseable URL', () => {
  assert.equal(isNamedServiceUrl('not a url', 'not a url'), false);
});
