'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { search, parseHfModelsOutput, extractLicense, isRetryable } = require('../../../src/search/adapters/huggingface');

// ---- stub fetch ----

function makeResponse(body, { status = 200 } = {}) {
  return {
    status,
    json: async () => body,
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

const CANNED_OK = [
  {
    modelId: 'bert-base-uncased',
    likes: 12345,
    tags: ['transformers', 'license:mit', 'text-generation'],
    pipeline_tag: 'feature-extraction',
    author: 'google',
  },
  {
    modelId: 'gpt2',
    likes: 9876,
    tags: ['transformers', 'license:apache-2.0', 'text-generation'],
    pipeline_tag: 'text-generation',
    author: 'openai',
  },
];

const CANNED_NO_LICENSE = [
  {
    modelId: 'orphan-model',
    likes: 10,
    tags: ['transformers'],
    pipeline_tag: 'text-generation',
    author: 'unknown',
  },
];

const CANNED_EMPTY = [];

// ---- tests ----

test('canned JSON maps to rows with stars from likes and license from tags', async () => {
  const fetch = stubFetch(makeResponse(CANNED_OK));
  const rows = await search('transformers', { fetch });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].name, 'bert-base-uncased');
  assert.equal(rows[0].stars, 12345);
  assert.equal(rows[0].license, 'mit');
  assert.equal(rows[0].url, 'https://huggingface.co/bert-base-uncased');
  assert.equal(rows[1].name, 'gpt2');
  assert.equal(rows[1].stars, 9876);
  assert.equal(rows[1].license, 'apache-2.0');
});

test('empty list returns empty array', async () => {
  const fetch = stubFetch(makeResponse(CANNED_EMPTY));
  const rows = await search('nonexistent-query-xyz', { fetch });
  assert.deepEqual(rows, []);
});

test('model without license tag gets null license', async () => {
  const fetch = stubFetch(makeResponse(CANNED_NO_LICENSE));
  const rows = await search('orphan', { fetch });
  assert.equal(rows[0].name, 'orphan-model');
  assert.equal(rows[0].license, null);
  assert.equal(rows[0].stars, 10);
});

test('429 status raises a retryable error', async () => {
  const fetch = stubFetch(makeResponse(null, { status: 429 }));
  await assert.rejects(search('q', { fetch }), /rate limited/);
});

test('network error is wrapped as retryable', async () => {
  const netErr = new Error('ECONNRESET');
  netErr.code = 'ECONNRESET';
  const fetch = stubFetch(netErr);
  await assert.rejects(search('q', { fetch }), /huggingface search failed/);
});

test('parseHfModelsOutput rejects non-array', () => {
  assert.throws(() => parseHfModelsOutput({}), /unexpected response shape/);
});

test('parseHfModelsOutput filters null rows from malformed entries', () => {
  const rows = parseHfModelsOutput([null, { modelId: 'valid' }]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, 'valid');
});

test('extractLicense pulls first license: tag value', () => {
  const tags = ['transformers', 'license:mit', 'license:apache-2.0'];
  assert.equal(extractLicense(tags), 'mit');
});

test('extractLicense returns null when no license tag', () => {
  assert.equal(extractLicense(['transformers']), null);
});

test('extractLicense returns null for non-array input', () => {
  assert.equal(extractLicense(null), null);
  assert.equal(extractLicense('not-array'), null);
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
