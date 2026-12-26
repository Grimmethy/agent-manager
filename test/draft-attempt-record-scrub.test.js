'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { scrubPreview } = require('../src/draft-attempt-record.js');

test('sk- key with a short body is redacted', () => {
  const out = scrubPreview('"auth": "sk-abc123def456"');
  assert.ok(out.includes('[redacted]'));
  assert.ok(!out.includes('sk-abc123'));
});

test('ghp_ GitHub token is redacted', () => {
  const token = 'ghp_' + 'a'.repeat(36);
  const out = scrubPreview(`token is ${token} here`);
  assert.ok(out.includes('[redacted]'));
  assert.ok(!out.includes('ghp_aaaa'));
});

test('github_pat_ fine-grained token is redacted', () => {
  const out = scrubPreview('use github_pat_11ABCDEFG0123456789_abcdefghijklmnop now');
  assert.ok(out.includes('[redacted]'));
  assert.ok(!out.includes('github_pat_11ABC'));
});

test('three-segment JWT with short segments is redacted', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.c2lnbmF0dXJl';
  const out = scrubPreview(`bearer-less jwt ${jwt} end`);
  assert.ok(out.includes('[redacted]'));
  assert.ok(!out.includes('eyJhbGciOiJIUzI1NiJ9'));
});

test('ordinary prose is unchanged', () => {
  assert.strictEqual(scrubPreview('fix the parser at line 42'), 'fix the parser at line 42');
});
