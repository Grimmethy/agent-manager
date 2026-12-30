'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isUrlAllowed } = require('../allowlist.js');

test('allows URLs in the allowlist', () => {
  const allowlist = ['https://example.com/*'];
  assert.equal(isUrlAllowed('https://example.com/', allowlist), true);
  assert.equal(isUrlAllowed('https://example.com/some/page', allowlist), true);
});

test('allows any path on an allowed origin under a /* pattern', () => {
  const allowlist = ['https://example.com/*'];
  assert.equal(isUrlAllowed('https://example.com/a/b/c?x=1', allowlist), true);
});

test('allows default port equal to the origin without a port', () => {
  assert.equal(isUrlAllowed('https://example.com:443/x', ['https://example.com/*']), true);
});

test('denies a different port on the same host', () => {
  assert.equal(isUrlAllowed('https://example.com:8443/', ['https://example.com/*']), false);
});

test('denies a different scheme on the same host', () => {
  assert.equal(isUrlAllowed('http://example.com/', ['https://example.com/*']), false);
});

test('denies non-http(s) schemes', () => {
  const allowlist = ['https://example.com/*'];
  assert.equal(isUrlAllowed('ftp://example.com/file', allowlist), false);
  assert.equal(isUrlAllowed('javascript:alert(1)', allowlist), false);
  assert.equal(isUrlAllowed('file:///etc/passwd', allowlist), false);
});

test('denies a lookalike host that only starts with the allowed host', () => {
  assert.equal(isUrlAllowed('https://100xbuilder.io.evil.example/', ['https://100xbuilder.io/*']), false);
});

test('denies a subdomain that is not in the allowlist', () => {
  assert.equal(isUrlAllowed('https://evil.100xbuilder.io/', ['https://100xbuilder.io/*']), false);
});

test('denies URLs that carry credentials', () => {
  assert.equal(isUrlAllowed('https://user:pass@example.com/', ['https://example.com/*']), false);
  assert.equal(isUrlAllowed('https://user@example.com/', ['https://example.com/*']), false);
});

test('denies a malformed URL', () => {
  assert.equal(isUrlAllowed('not a url', ['https://example.com/*']), false);
  assert.equal(isUrlAllowed('', ['https://example.com/*']), false);
});

test('a malformed pattern matches nothing', () => {
  assert.equal(isUrlAllowed('https://example.com/', ['not a pattern', 'ftp://example.com/*']), false);
});

test('an origin-only pattern without /* matches only the exact path', () => {
  assert.equal(isUrlAllowed('https://example.com/', ['https://example.com']), true);
  assert.equal(isUrlAllowed('https://example.com/other', ['https://example.com']), false);
});
