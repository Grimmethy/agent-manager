// Run: node --test browser-extension/test/refusal.test.js

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { isPasswordField, isForbiddenControl, isSendAllowed } = require('../refusal.js');

test('password type field is refused', () => {
  assert.equal(isPasswordField({ type: 'password' }), true);
});

test('current-password and new-password autocomplete are refused', () => {
  assert.equal(isPasswordField({ autocomplete: 'current-password' }), true);
  assert.equal(isPasswordField({ autocomplete: 'new-password' }), true);
});

test('ordinary text field is not a password field', () => {
  assert.equal(isPasswordField({ type: 'text', autocomplete: 'name' }), false);
  assert.equal(isPasswordField(null), false);
});

test('Pay button is refused', () => {
  assert.equal(isForbiddenControl({ text: 'Pay' }), true);
});

test('Checkout and Delete are refused', () => {
  assert.equal(isForbiddenControl({ text: 'Checkout' }), true);
  assert.equal(isForbiddenControl({ text: 'Delete' }), true);
});

test('forbidden word inside the enclosing form is refused', () => {
  assert.equal(isForbiddenControl({ text: 'OK', formText: 'Confirm purchase: Buy now' }), true);
});

test('whole-word rule: Payment is not refused', () => {
  assert.equal(isForbiddenControl({ text: 'Payment' }), false);
});

test('Send is refused unless the job allows it', () => {
  assert.equal(isSendAllowed({}), false);
  assert.equal(isSendAllowed({ policy: {} }), false);
  assert.equal(isSendAllowed({ policy: { allow: [] } }), false);
  assert.equal(isSendAllowed({ policy: { allow: ['read'] } }), false);
  assert.equal(isSendAllowed({ policy: { allow: ['send'] } }), true);
  assert.equal(isSendAllowed({ policy: { allow: ['submit'] } }), true);
});
