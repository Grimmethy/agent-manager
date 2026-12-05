'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { detectSecrets, redactSecrets, hasSecrets } = require('../src/secrets.js');

// Privacy principle: ambient capture systems must detect and redact sensitive content
// regardless of deployment model (local vs. multi-tenant). This is the Microsoft Recall
// precedent: even single-user, on-device capture is objectionable if it captures passwords,
// API keys, or other secrets without filtering.

test('privacy principle: detects API keys in task context', () => {
  const text = 'Use API_KEY=sk-1234567890abcdef1234567890abcdef for authentication';
  const findings = detectSecrets(text);
  assert.ok(findings.length > 0, 'should detect at least one secret');
  assert.ok(findings.some(f => f.type === 'API Key'), 'should identify as API Key type');
});

test('privacy principle: detects bearer tokens in logs', () => {
  const text = 'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
  const findings = detectSecrets(text);
  assert.ok(findings.length > 0, 'should detect bearer token');
});

test('privacy principle: detects AWS access keys', () => {
  const text = 'AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE';
  const findings = detectSecrets(text);
  assert.ok(findings.some(f => f.type === 'AWS Access Key'), 'should detect AWS key');
});

test('privacy principle: redacts detected secrets from captured text', () => {
  const text = 'Connect to postgres://user:pass@host/db with token=abcdef1234567890';
  const redacted = redactSecrets(text);
  assert.ok(!redacted.includes('postgres://user:pass@host/db'), 'should redact connection string');
  assert.ok(redacted.includes('***REDACTED***'), 'should contain redaction marker');
});

test('privacy principle: hasSecrets returns boolean', () => {
  assert.equal(hasSecrets('safe text'), false, 'safe text has no secrets');
  assert.equal(hasSecrets('API_KEY=sk-1234567890abcdef'), true, 'text with API key has secrets');
});

test('privacy principle: handles empty and null input gracefully', () => {
  assert.deepEqual(detectSecrets(''), []);
  assert.deepEqual(detectSecrets(null), []);
  assert.equal(redactSecrets(''), '');
  assert.equal(redactSecrets(null), null);
});

test('privacy principle: detects multiple secret types in single text', () => {
  const text = 'Config: api_key=abcdef1234567890, aws=AKIAIOSFODNN7EXAMPLE, token=ghp_1234567890abcdefghijklmnopqrstuvwxyz';
  const findings = detectSecrets(text);
  const types = findings.map(f => f.type);
  assert.ok(types.includes('API Key'), 'should detect API key');
  assert.ok(types.includes('AWS Access Key'), 'should detect AWS key');
  assert.ok(types.includes('GitHub Token'), 'should detect GitHub token');
});

test('privacy principle: redaction preserves non-secret content structure', () => {
  const text = 'Line 1: normal text\nLine 2: API_KEY=sk-1234567890abcdef\nLine 3: more normal text';
  const redacted = redactSecrets(text);
  assert.ok(redacted.includes('Line 1: normal text'), 'should preserve line 1');
  assert.ok(redacted.includes('Line 3: more normal text'), 'should preserve line 3');
  assert.ok(redacted.includes('***REDACTED***'), 'should redact secret');
});
