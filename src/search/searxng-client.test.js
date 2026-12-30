'use strict';

// Tests for src/search/searxng-client.js. Every live dependency is stubbed:
// http.request is replaced with a fake that returns controlled responses.
// No network, no real SearXNG.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { searchSearxng, SEARXNG_ERROR_CODES, isLocalHost } = require('./searxng-client');

// --- Error code existence ---

test('SEARXNG_ERROR_CODES exports STATUS_NOT_OK', () => {
  assert.equal(SEARXNG_ERROR_CODES.STATUS_NOT_OK, 'SEARXNG_STATUS_NOT_OK');
});

test('SEARXNG_ERROR_CODES exports INVALID_BODY', () => {
  assert.equal(SEARXNG_ERROR_CODES.INVALID_BODY, 'SEARXNG_INVALID_BODY');
});

test('SEARXNG_ERROR_CODES exports TIMEOUT', () => {
  assert.equal(SEARXNG_ERROR_CODES.TIMEOUT, 'SEARXNG_TIMEOUT');
});

test('SEARXNG_ERROR_CODES exports CONNECTION_ERROR', () => {
  assert.equal(SEARXNG_ERROR_CODES.CONNECTION_ERROR, 'SEARXNG_CONNECTION_ERROR');
});

test('SEARXNG_ERROR_CODES exports NON_LOCAL_HOST', () => {
  assert.equal(SEARXNG_ERROR_CODES.NON_LOCAL_HOST, 'SEARXNG_NON_LOCAL_HOST');
});

test('isLocalHost accepts 127.0.0.1 and localhost', () => {
  assert.equal(isLocalHost('127.0.0.1'), true);
  assert.equal(isLocalHost('localhost'), true);
});

test('isLocalHost rejects external hosts', () => {
  assert.equal(isLocalHost('example.com'), false);
  assert.equal(isLocalHost('10.0.0.1'), false);
  assert.equal(isLocalHost(''), false);
});

// --- Helper: build a fake http.request ---

// makeFakeRequest returns a function that mimics http.request(opts, callback).
// When the returned function is called, it:
//   1. Calls callback(res) on nextTick (simulating Node's async callback)
//   2. Returns the req object for test assertions
function makeFakeRequest({ statusCode, body, delay = 0, errorOnConnect = null, errorOnEnd = null } = {}) {
  let ended = false;
  let destroyed = false;
  const listeners = {};
  const res = {
    statusCode,
    setEncoding() {},
    on(event, fn) { (listeners[event] = listeners[event] || []).push(fn); },
    emit(event, ...args) { (listeners[event] || []).forEach((fn) => fn(...args)); },
  };
  const req = {
    on(event, fn) { (listeners[event] = listeners[event] || []).push(fn); },
    emit(event, ...args) { (listeners[event] || []).forEach((fn) => fn(...args)); },
    destroy(err) { destroyed = true; if (err) req.emit('error', err); },
    write() {},
    end() {
      ended = true;
      if (errorOnConnect) {
        process.nextTick(() => req.emit('error', errorOnConnect));
        return;
      }
      if (errorOnEnd) {
        process.nextTick(() => req.emit('error', errorOnEnd));
        return;
      }
      if (delay > 0) {
        setTimeout(() => {
          res.emit('data', Buffer.from(body));
          res.emit('end');
        }, delay);
      } else {
        process.nextTick(() => {
          res.emit('data', Buffer.from(body));
          res.emit('end');
        });
      }
    },
    _res: res,
    _destroyed: () => destroyed,
    _ended: () => ended,
  };

  // Return a function that mimics http.request(options, callback)
  const fakeHttpRequest = function (opts, callback) {
    // Call the response callback with the response object (Node does this async)
    process.nextTick(() => callback(res));
    return req;
  };
  fakeHttpRequest._req = req;
  return fakeHttpRequest;
}

// --- Success scenario ---

test('searchSearxng returns parsed JSON on 200', async () => {
  const results = [{ title: 'Test result', url: 'https://example.com' }];
  const fakeHttp = makeFakeRequest({ statusCode: 200, body: JSON.stringify({ results }) });
  const response = await searchSearxng('test query', { httpRequest: fakeHttp });
  assert.deepEqual(response, { results });
  assert.ok(fakeHttp._req._ended(), 'request was ended');
});

// --- Error scenarios ---

test('searchSearxng rejects with STATUS_NOT_OK on non-200', async () => {
  const fakeHttp = makeFakeRequest({ statusCode: 500, body: 'Internal Server Error' });
  try {
    await searchSearxng('test', { httpRequest: fakeHttp });
    assert.fail('should have rejected');
  } catch (e) {
    assert.equal(e.code, SEARXNG_ERROR_CODES.STATUS_NOT_OK);
    assert.ok(e.message.includes('500'));
  }
});

test('searchSearxng rejects with INVALID_BODY on unparseable JSON', async () => {
  const fakeHttp = makeFakeRequest({ statusCode: 200, body: 'not json at all' });
  try {
    await searchSearxng('test', { httpRequest: fakeHttp });
    assert.fail('should have rejected');
  } catch (e) {
    assert.equal(e.code, SEARXNG_ERROR_CODES.INVALID_BODY);
  }
});

test('searchSearxng rejects with TIMEOUT on socket timeout', async () => {
  // Use delay > 0 so the fake doesn't emit response before the timeout fires
  const fakeHttp = makeFakeRequest({ statusCode: 200, body: '{}', delay: 1000 });
  const fakeReq = fakeHttp._req;
  // Trigger timeout before the delayed response
  setTimeout(() => fakeReq.emit('timeout'), 1);
  try {
    await searchSearxng('test', { httpRequest: fakeHttp, timeoutMs: 5 });
    assert.fail('should have rejected');
  } catch (e) {
    assert.equal(e.code, SEARXNG_ERROR_CODES.TIMEOUT);
    assert.equal(e.timeoutMs, 5);
  }
});

test('searchSearxng rejects with CONNECTION_ERROR on connection failure', async () => {
  const fakeHttp = makeFakeRequest({ statusCode: 200, body: '{}' });
  const fakeReq = fakeHttp._req;
  process.nextTick(() => fakeReq.emit('error', Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' })));
  try {
    await searchSearxng('test', { httpRequest: fakeHttp });
    assert.fail('should have rejected');
  } catch (e) {
    assert.equal(e.code, SEARXNG_ERROR_CODES.CONNECTION_ERROR);
    assert.equal(e.nodeCode, 'ECONNREFUSED');
  }
});

test('searchSearxng rejects with NON_LOCAL_HOST on external host', async () => {
  try {
    await searchSearxng('test', { host: 'evil.com' });
    assert.fail('should have rejected');
  } catch (e) {
    assert.equal(e.code, SEARXNG_ERROR_CODES.NON_LOCAL_HOST);
    assert.equal(e.host, 'evil.com');
  }
});

test('searchSearxng rejects with INVALID_BODY on empty query', async () => {
  const fakeHttp = makeFakeRequest();
  try {
    await searchSearxng('', { httpRequest: fakeHttp });
    assert.fail('should have rejected');
  } catch (e) {
    assert.equal(e.code, SEARXNG_ERROR_CODES.INVALID_BODY);
  }
});

test('searchSearxng rejects with INVALID_BODY on non-string query', async () => {
  const fakeHttp = makeFakeRequest();
  try {
    await searchSearxng(42, { httpRequest: fakeHttp });
    assert.fail('should have rejected');
  } catch (e) {
    assert.equal(e.code, SEARXNG_ERROR_CODES.INVALID_BODY);
  }
});
