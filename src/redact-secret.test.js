'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { redactSecret } = require('./redact-secret.js');

// Local queue-backed fake fetch: each call returns the next queued item, or throws it if it is an Error.
function queuedFetch(queue) {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, init });
    const next = queue.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  fetchFn.calls = calls;
  return fetchFn;
}

const SECRET = 'pa"ss\\w rd&x+y';

test('redacts raw, URL-encoded and JSON-escaped forms echoed in a non-JSON error body', async () => {
  const raw = SECRET;
  const encoded = encodeURIComponent(SECRET);
  const jsonForm = JSON.stringify(SECRET).slice(1, -1);
  const body = `upstream said: token=${raw} q=${encoded} body=${jsonForm}`;
  const fakeFetch = queuedFetch([{ status: 400, body }]);
  const res = await fakeFetch('https://example.invalid/x', {});
  const out = redactSecret(res.body, SECRET);
  assert.ok(!out.includes(raw), 'raw form remains');
  assert.ok(!out.includes(encoded), 'URL-encoded form remains');
  assert.ok(!out.includes(jsonForm), 'JSON-escaped form remains');
  assert.ok(out.includes('[redacted]'));
});

test('redacts a secret inside a transport Error message', async () => {
  const fakeFetch = queuedFetch([new Error(`connect failed for key ${SECRET}`)]);
  let caught;
  try {
    await fakeFetch('https://example.invalid/x', {});
  } catch (e) {
    caught = e;
  }
  assert.ok(caught instanceof Error);
  const out = redactSecret(caught, SECRET);
  assert.ok(!out.includes(SECRET), 'secret remains in error text');
  assert.ok(out.includes('connect failed for key [redacted]'));
});

test('empty and non-string secrets return text unchanged', () => {
  const text = 'hello 42 null world';
  assert.strictEqual(redactSecret(text, ''), text);
  assert.strictEqual(redactSecret(text, 42), text);
  assert.strictEqual(redactSecret(text, null), text);
  assert.strictEqual(redactSecret(text, undefined), text);
});

test('lone-surrogate secret does not throw and its raw form is removed', () => {
  const secret = '\uD800';
  const text = `before ${secret} after`;
  let out;
  assert.doesNotThrow(() => { out = redactSecret(text, secret); });
  assert.ok(!out.includes(secret), 'raw lone surrogate remains');
  assert.strictEqual(out, 'before [redacted] after');
});
