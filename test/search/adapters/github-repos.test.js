'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { search, parseReposOutput, isRetryable } = require('../../../src/search/adapters/github-repos');

// ---- canned JSON fixtures ----

const CANNED_OK = [
  {
    name: 'express',
    url: 'https://github.com/expressjs/express',
    license: { spdxId: 'MIT' },
    stargazersCount: 100000,
    updatedAt: '2026-01-15T10:00:00Z',
  },
  {
    name: 'fastify',
    url: 'https://github.com/fastify/fastify',
    license: { spdxId: 'MIT' },
    stargazersCount: 40000,
    updatedAt: '2026-02-01T12:00:00Z',
  },
];

const CANNED_EMPTY = [];

// ---- stub execGh ----

function stubExecGh(stdoutOrError) {
  if (stdoutOrError instanceof Error) {
    return async () => {
      throw stdoutOrError;
    };
  }
  return async () => stdoutOrError;
}

// ---- tests ----

test('canned JSON maps to contract rows with stars and license', async () => {
  const execGh = stubExecGh(JSON.stringify(CANNED_OK));
  const rows = await search('framework', { execGh });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].name, 'express');
  assert.equal(rows[0].url, 'https://github.com/expressjs/express');
  assert.equal(rows[0].license, 'MIT');
  assert.equal(rows[0].stars, 100000);
  assert.equal(rows[0].updatedAt, '2026-01-15T10:00:00Z');
  assert.equal(rows[1].name, 'fastify');
  assert.equal(rows[1].stars, 40000);
});

test('empty JSON returns an empty array', async () => {
  const execGh = stubExecGh(JSON.stringify(CANNED_EMPTY));
  const rows = await search('nonexistent-query-xyz', { execGh });
  assert.deepEqual(rows, []);
});

test('missing license spdxId produces null license', async () => {
  const data = [
    {
      name: 'orphan',
      url: 'https://github.com/example/orphan',
      license: null,
      stargazersCount: 5,
      updatedAt: '2025-01-01T00:00:00Z',
    },
  ];
  const execGh = stubExecGh(JSON.stringify(data));
  const rows = await search('orphan', { execGh });
  assert.equal(rows[0].license, null);
});

test('rate-limit error is retryable', async () => {
  const err = new Error('rate limited');
  err.status = 429;
  assert.equal(isRetryable(err), true);
});

test('network ECONNRESET is retryable', async () => {
  const err = new Error('connection reset');
  err.code = 'ECONNRESET';
  assert.equal(isRetryable(err), true);
});

test('network ETIMEDOUT is retryable', async () => {
  const err = new Error('timed out');
  err.code = 'ETIMEDOUT';
  assert.equal(isRetryable(err), true);
});

test('non-retryable 400 error is not retryable', async () => {
  const err = new Error('bad request');
  err.status = 400;
  assert.equal(isRetryable(err), false);
});

test('execGh network failure is thrown through', async () => {
  const netErr = new Error('ECONNRESET');
  netErr.code = 'ECONNRESET';
  const execGh = stubExecGh(netErr);
  await assert.rejects(search('q', { execGh }), /gh search repos failed/);
});

test('execGh throws when no execGh is injected', async () => {
  await assert.rejects(search('q'), /requires an execGh function/);
});

test('parseReposOutput rejects non-array JSON', () => {
  assert.throws(() => parseReposOutput('{"not":"array"}'), /unexpected output shape/);
});

test('parseReposOutput handles missing fields gracefully', async () => {
  const data = [{ name: 'bare' }];
  const rows = parseReposOutput(JSON.stringify(data));
  assert.equal(rows[0].name, 'bare');
  assert.equal(rows[0].url, null);
  assert.equal(rows[0].license, null);
  assert.equal(rows[0].stars, null);
  assert.equal(rows[0].updatedAt, null);
});
