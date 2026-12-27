'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { search, deriveCandidates, parsePypiJsonResponse, isRetryable } = require('../../../src/search/adapters/pypi');

// ---- stub fetch ----

function makeResponse(body, { status = 200 } = {}) {
  return {
    status,
    json: async () => body,
  };
}

// buildFetch returns a function that responds per-URL prefix (for simulating 404s).
function buildFetch(responsesByUrl) {
  return async (url) => {
    for (const [prefix, resp] of Object.entries(responsesByUrl)) {
      if (typeof url === 'string' && url.includes(prefix)) {
        return resp;
      }
    }
    return makeResponse(null, { status: 404 });
  };
}

// ---- canned fixtures ----

const CANNED_PYPI_JSON = {
  info: {
    name: 'express',
    home_page: 'https://expressjs.com',
    license: 'MIT',
    summary: 'Fast, unopinionated, minimalist web framework',
    version: '4.18.2',
  },
};

const CANNED_PYPI_NO_LICENSE = {
  info: {
    name: 'orphan-pkg',
    home_page: 'https://example.com/orphan',
    summary: 'No license',
    version: '0.0.1',
  },
};

// ---- tests ----

test('deriveCandidates slugifies and returns primary + underscore variant', () => {
  const cands = deriveCandidates('my cool package');
  assert.deepEqual(cands, ['my-cool-package', 'my_cool_package']);
});

test('deriveCandidates returns single candidate when slug equals underscore form', () => {
  const cands = deriveCandidates('express');
  assert.deepEqual(cands, ['express']);
});

test('deriveCandidates drops empty query', () => {
  assert.deepEqual(deriveCandidates(''), []);
});

test('canned PyPI JSON maps to row with stars=0 and license', async () => {
  const fetch = buildFetch({
    'pypi.org/pypi/my-cool-package/json': makeResponse(CANNED_PYPI_JSON),
  });
  const rows = await search('my cool package', { fetch });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, 'express');
  assert.equal(rows[0].url, 'https://expressjs.com');
  assert.equal(rows[0].license, 'MIT');
  assert.equal(rows[0].stars, 0);
});

test('primary candidate 404 falls back to secondary candidate', async () => {
  let calls = 0;
  const fetch = async (url) => {
    calls++;
    if (url.includes('my-cool-package')) {
      return makeResponse(null, { status: 404 });
    }
    return makeResponse(CANNED_PYPI_JSON);
  };
  const rows = await search('my cool package', { fetch });
  assert.equal(rows.length, 1);
  assert.equal(calls, 2);
});

test('both candidates 404 returns empty array', async () => {
  const fetch = async () => makeResponse(null, { status: 404 });
  const rows = await search('nonexistent-xyz', { fetch });
  assert.deepEqual(rows, []);
});

test('429 on primary candidate raises retryable error', async () => {
  const fetch = async (url) => {
    if (url.includes('my-cool-package')) {
      return makeResponse(null, { status: 429 });
    }
    return makeResponse(CANNED_PYPI_JSON);
  };
  await assert.rejects(search('my cool package', { fetch }), /rate limited/);
});

test('network error on primary candidate is retryable', async () => {
  const netErr = new Error('ECONNRESET');
  netErr.code = 'ECONNRESET';
  const fetch = async () => {
    throw netErr;
  };
  await assert.rejects(search('q', { fetch }), /pypi search failed/);
});

test('missing license field produces null license', async () => {
  const fetch = buildFetch({
    'pypi.org/pypi/orphan-pkg/json': makeResponse(CANNED_PYPI_NO_LICENSE),
  });
  const rows = await search('orphan-pkg', { fetch });
  assert.equal(rows[0].license, null);
});

test('parsePypiJsonResponse maps info fields correctly', () => {
  const row = parsePypiJsonResponse(CANNED_PYPI_JSON);
  assert.equal(row.name, 'express');
  assert.equal(row.license, 'MIT');
  assert.equal(row.stars, 0);
  assert.equal(row.url, 'https://expressjs.com');
});

test('parsePypiJsonResponse rejects missing info', () => {
  assert.throws(() => parsePypiJsonResponse({}), /missing info object/);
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
