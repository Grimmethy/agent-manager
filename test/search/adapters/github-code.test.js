'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { search, parseCodeOutput, enrichRows, isRetryable } = require('../../../src/search/adapters/github-code');

// ---- canned JSON fixtures ----

const CANNED_OK = [
  {
    repository: 'expressjs/express',
    path: 'index.js',
    url: 'https://github.com/expressjs/express/blob/main/index.js',
  },
  {
    repository: 'fastify/fastify',
    path: 'lib/reply.js',
    url: 'https://github.com/fastify/fastify/blob/main/lib/reply.js',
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

test('canned JSON maps hits to rows with repository, path, url', async () => {
  const execGh = stubExecGh(JSON.stringify(CANNED_OK));
  const rows = await search('const express', { execGh });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].repository, 'expressjs/express');
  assert.equal(rows[0].owner, 'expressjs');
  assert.equal(rows[0].repo, 'express');
  assert.equal(rows[0].path, 'index.js');
  assert.equal(rows[0].url, 'https://github.com/expressjs/express/blob/main/index.js');
  assert.equal(rows[0].stars, null);
  assert.equal(rows[0].license, null);
});

test('empty JSON returns an empty array', async () => {
  const execGh = stubExecGh(JSON.stringify(CANNED_EMPTY));
  const rows = await search('nonexistent-query-xyz', { execGh });
  assert.deepEqual(rows, []);
});

test('missing lookup function leaves stars and license as null', async () => {
  const execGh = stubExecGh(JSON.stringify(CANNED_OK));
  const rows = await search('const express', { execGh });
  assert.equal(rows[0].stars, null);
  assert.equal(rows[0].license, null);
});

test('repo lookup fills stars and license when present', async () => {
  const execGh = stubExecGh(JSON.stringify(CANNED_OK));
  const repoLookup = async (repo) => {
    if (repo === 'expressjs/express') return { stars: 100000, license: 'MIT' };
    if (repo === 'fastify/fastify') return { stars: 40000, license: 'MIT' };
    return null;
  };
  const rows = await search('const express', { execGh, repoLookup });
  assert.equal(rows[0].stars, 100000);
  assert.equal(rows[0].license, 'MIT');
  assert.equal(rows[1].stars, 40000);
  assert.equal(rows[1].license, 'MIT');
});

test('repo lookup failure falls back to null stars/license (missing-lookup fallback)', async () => {
  const execGh = stubExecGh(JSON.stringify(CANNED_OK));
  const repoLookup = async () => {
    throw new Error('lookup service down');
  };
  const rows = await search('const express', { execGh, repoLookup });
  assert.equal(rows[0].stars, null);
  assert.equal(rows[0].license, null);
  assert.equal(rows[1].stars, null);
  assert.equal(rows[1].license, null);
});

test('repo lookup returning null leaves stars/license as null', async () => {
  const execGh = stubExecGh(JSON.stringify(CANNED_OK));
  const repoLookup = async () => null;
  const rows = await search('const express', { execGh, repoLookup });
  assert.equal(rows[0].stars, null);
  assert.equal(rows[0].license, null);
});

test('repo lookup with partial data fills only what is present', async () => {
  const execGh = stubExecGh(JSON.stringify(CANNED_OK));
  const repoLookup = async () => ({ stars: 5000, license: undefined });
  const rows = await search('const express', { execGh, repoLookup });
  assert.equal(rows[0].stars, 5000);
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

test('non-retryable 400 error is not retryable', async () => {
  const err = new Error('bad request');
  err.status = 400;
  assert.equal(isRetryable(err), false);
});

test('execGh network failure is thrown through', async () => {
  const netErr = new Error('ECONNRESET');
  netErr.code = 'ECONNRESET';
  const execGh = stubExecGh(netErr);
  await assert.rejects(search('q', { execGh }), /gh search code failed/);
});

test('execGh throws when no execGh is injected', async () => {
  await assert.rejects(search('q'), /requires an execGh function/);
});

test('parseCodeOutput rejects non-array JSON', () => {
  assert.throws(() => parseCodeOutput('{"not":"array"}'), /unexpected output shape/);
});

test('parseCodeOutput handles missing fields gracefully', async () => {
  const data = [{ repository: 'owner/repo' }];
  const rows = parseCodeOutput(JSON.stringify(data));
  assert.equal(rows[0].repository, 'owner/repo');
  assert.equal(rows[0].owner, 'owner');
  assert.equal(rows[0].repo, 'repo');
  assert.equal(rows[0].path, null);
  assert.equal(rows[0].url, null);
});

test('enrichRows without repoLookup returns rows unchanged', async () => {
  const rows = [{ repository: 'a/b', path: 'c.js', url: 'https://x', stars: null, license: null }];
  const result = await enrichRows(rows);
  assert.equal(result.length, 1);
  assert.equal(result[0].stars, null);
});
