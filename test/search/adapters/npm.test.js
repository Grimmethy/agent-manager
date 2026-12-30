'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { search, parseNpmSearchOutput, isRetryable } = require('../../../src/search/adapters/npm');

// ---- stub fetch ----

function makeResponse(body, { status = 200, json } = {}) {
  return {
    status,
    json: json || (async () => body),
  };
}

function stubFetch(responseOrError) {
  if (responseOrError instanceof Error) {
    return async () => {
      throw responseOrError;
    };
  }
  return async () => responseOrError;
}

// ---- canned fixtures ----

const CANNED_OK = {
  objects: [
    {
      package: {
        name: 'express',
        version: '4.18.2',
        license: 'MIT',
        description: 'Fast, unopinionated, minimalist web framework',
      },
    },
    {
      package: {
        name: 'fastify',
        version: '4.26.0',
        license: 'MIT',
        description: 'Fast and low overhead web framework',
      },
    },
  ],
};

const CANNED_EMPTY = { objects: [] };

const CANNED_NO_LICENSE = {
  objects: [
    {
      package: {
        name: 'orphan-pkg',
        version: '0.0.1',
        description: 'No license declared',
      },
    },
  ],
};

// ---- tests ----

test('canned JSON maps to contract rows with stars=null and license', async () => {
  const fetch = stubFetch(makeResponse(CANNED_OK));
  const rows = await search('framework', { fetch });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].name, 'express');
  assert.equal(rows[0].url, 'https://www.npmjs.com/package/express');
  assert.equal(rows[0].license, 'MIT');
  assert.equal(rows[0].stars, null);
  assert.equal(rows[1].name, 'fastify');
  assert.equal(rows[1].license, 'MIT');
});

test('empty result set returns empty array', async () => {
  const fetch = stubFetch(makeResponse(CANNED_EMPTY));
  const rows = await search('nonexistent-query-xyz', { fetch });
  assert.deepEqual(rows, []);
});

test('missing license field produces null license', async () => {
  const fetch = stubFetch(makeResponse(CANNED_NO_LICENSE));
  const rows = await search('orphan', { fetch });
  assert.equal(rows[0].name, 'orphan-pkg');
  assert.equal(rows[0].license, null);
});

test('429 status raises a retryable error', async () => {
  const fetch = stubFetch(makeResponse(null, { status: 429 }));
  await assert.rejects(search('q', { fetch }), /rate limited/);
});

test('network error is wrapped as retryable', async () => {
  const netErr = new Error('ECONNRESET');
  netErr.code = 'ECONNRESET';
  const fetch = stubFetch(netErr);
  await assert.rejects(search('q', { fetch }), /npm search failed/);
});

test('parseNpmSearchOutput rejects non-array objects', () => {
  assert.throws(() => parseNpmSearchOutput({}), /unexpected response shape/);
});

test('parseNpmSearchOutput rejects missing objects key', () => {
  assert.throws(() => parseNpmSearchOutput({ data: [] }), /unexpected response shape/);
});

test('parseNpmSearchOutput handles missing package fields gracefully', () => {
  const rows = parseNpmSearchOutput({ objects: [{ package: {} }] });
  assert.equal(rows[0].name, null);
  assert.equal(rows[0].url, null);
  assert.equal(rows[0].license, null);
  assert.equal(rows[0].stars, null);
});

test('isRetryable recognises 429', () => {
  const err = new Error('rate limited');
  err.status = 429;
  assert.equal(isRetryable(err), true);
});

test('isRetryable recognises ECONNRESET', () => {
  const err = new Error('connection reset');
  err.code = 'ECONNRESET';
  assert.equal(isRetryable(err), true);
});

test('isRetryable rejects non-retryable 400', () => {
  const err = new Error('bad request');
  err.status = 400;
  assert.equal(isRetryable(err), false);
});

test('fetch injection is required', async () => {
  await assert.rejects(search('q'), /requires a fetch function/);
});

test('non-2xx non-429 status throws non-retryable error', async () => {
  const fetch = stubFetch(makeResponse(null, { status: 500 }));
  await assert.rejects(search('q', { fetch }), /status 500/);
});

test('isRetryable recognises statusCode 429', () => {
  const err = new Error('too many requests');
  err.statusCode = 429;
  assert.equal(isRetryable(err), true);
});

test('isRetryable recognises rate limit message case-insensitively', () => {
  const err = new Error('Rate Limit exceeded');
  assert.equal(isRetryable(err), true);
});

test('isRetryable recognises every transport error code', () => {
  for (const code of ['ECONNREFUSED', 'ETIMEDOUT', 'ECONNRESET', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN']) {
    const err = new Error('transport failure');
    err.code = code;
    assert.equal(isRetryable(err), true, code);
  }
});

test('isRetryable returns false for null and non-object input', () => {
  assert.equal(isRetryable(null), false);
  assert.equal(isRetryable('boom'), false);
});

test('negative weekly downloads become null', () => {
  const rows = parseNpmSearchOutput({ objects: [{ package: { name: 'neg' }, downloads: { weekly: -1 } }] });
  assert.equal(rows[0].downloads, null);
});

test('non-finite weekly downloads become null', () => {
  const rows = parseNpmSearchOutput({ objects: [{ package: { name: 'inf' }, downloads: { weekly: Infinity } }] });
  assert.equal(rows[0].downloads, null);
});

test('non-string date becomes null lastCommit', () => {
  const rows = parseNpmSearchOutput({ objects: [{ package: { name: 'num', date: new Date('2024-06-15T10:00:00.000Z') } }] });
  assert.equal(rows[0].lastCommit, null);
});
