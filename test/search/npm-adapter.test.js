'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { search, parseNpmSearchOutput, isRetryable } = require('../../src/search/adapters/npm');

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

// ---- fixtures ----

const FULL_ANSWER = {
  objects: [
    {
      package: {
        name: '@deepseek-ai/dsh-jobs',
        version: '1.2.3',
        license: 'Apache-2.0',
        description: 'DeepSeek jobs',
        date: '2024-06-15T10:00:00.000Z',
        links: {
          homepage: 'https://example.com',
          repository: 'git+https://github.com/o/repo.git',
        },
      },
      score: { quality: 0.9 },
      downloads: { weekly: 773882 },
    },
  ],
};

const MISSING_FIELDS_ANSWER = {
  objects: [
    {
      package: {
        name: 'bare-pkg',
        version: '0.0.1',
        description: 'No extras',
      },
    },
  ],
};

const ODD_VALUES_ANSWER = {
  objects: [
    {
      package: {
        name: 'odd-pkg',
        version: '1.0.0',
        license: 'MIT',
        description: 'Odd values',
        date: 'not-a-date',
        links: {
          repository: 'ssh://git@github.com:owner/repo.git',
        },
      },
      downloads: { weekly: 'three' },
    },
  ],
};

// ---- tests ----

test('full answer fills downloads, lastCommit, repository and stars is null', async () => {
  const fetch = stubFetch(makeResponse(FULL_ANSWER));
  const rows = await search('deepseek', { fetch });
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.name, '@deepseek-ai/dsh-jobs');
  assert.equal(row.url, 'https://www.npmjs.com/package/@deepseek-ai/dsh-jobs');
  assert.equal(row.license, 'Apache-2.0');
  assert.equal(row.stars, null);
  assert.equal(row.description, 'DeepSeek jobs');
  assert.equal(row.version, '1.2.3');
  assert.equal(row.downloads, 773882);
  assert.equal(row.lastCommit, '2024-06-15T10:00:00.000Z');
  assert.equal(row.repository, 'https://github.com/o/repo');
});

test('answer without downloads/date/links gives null for each and no error', async () => {
  const fetch = stubFetch(makeResponse(MISSING_FIELDS_ANSWER));
  const rows = await search('bare', { fetch });
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.stars, null);
  assert.equal(row.downloads, null);
  assert.equal(row.lastCommit, null);
  assert.equal(row.repository, null);
  assert.equal(row.name, 'bare-pkg');
});

test('no row from the npm adapter has stars === 0', async () => {
  const checkNoZeroStars = async (answer, label) => {
    const f = stubFetch(makeResponse(answer));
    const rows = await search(label, { fetch: f });
    for (const row of rows) {
      assert.notEqual(row.stars, 0, `row ${row.name} has stars 0`);
    }
  };
  await checkNoZeroStars(FULL_ANSWER, 'deepseek');
  await checkNoZeroStars(MISSING_FIELDS_ANSWER, 'bare');
  await checkNoZeroStars(ODD_VALUES_ANSWER, 'odd');
});

test('odd values (string weekly, invalid date) give null; ssh repo normalizes', async () => {
  const fetch = stubFetch(makeResponse(ODD_VALUES_ANSWER));
  const rows = await search('odd', { fetch });
  const row = rows[0];
  assert.equal(row.downloads, null, 'string weekly should be null');
  assert.equal(row.lastCommit, null, 'invalid date should be null');
  assert.equal(row.repository, 'https://github.com/owner/repo', 'ssh repo should normalize to https');
});

test('http:// repository (not https) gives null', () => {
  const rows = parseNpmSearchOutput({ objects: [{ package: { name: 'http-pkg', links: { repository: 'http://example.com/x' } } }] });
  assert.equal(rows[0].repository, null);
});

test('git+ssh:// form is normalized to https', () => {
  const rows = parseNpmSearchOutput({ objects: [{ package: { name: 'gitssh-pkg', links: { repository: 'git+ssh://git@github.com/owner/repo.git' } } }] });
  assert.equal(rows[0].repository, 'https://github.com/owner/repo');
});

test('ssh://git@ form is normalized to https', async () => {
  const data = {
    objects: [
      {
        package: {
          name: 'ssh-pkg',
          version: '1.0.0',
          links: { repository: 'ssh://git@github.com/owner/repo.git' },
        },
      },
    ],
  };
  const rows = parseNpmSearchOutput(data);
  assert.equal(rows[0].repository, 'https://github.com/owner/repo');
});

test('git:// form is normalized to https', () => {
  const data = {
    objects: [
      {
        package: {
          name: 'git-pkg',
          version: '1.0.0',
          links: { repository: 'git://github.com/owner/repo.git' },
        },
      },
    ],
  };
  const rows = parseNpmSearchOutput(data);
  assert.equal(rows[0].repository, 'https://github.com/owner/repo');
});

test('git+ prefix is stripped', () => {
  const data = {
    objects: [
      {
        package: {
          name: 'prefix-pkg',
          version: '1.0.0',
          links: { repository: 'git+https://github.com/owner/repo.git' },
        },
      },
    ],
  };
  const rows = parseNpmSearchOutput(data);
  assert.equal(rows[0].repository, 'https://github.com/owner/repo');
});

test('non-https repository (ftp) gives null', () => {
  const data = {
    objects: [
      {
        package: {
          name: 'ftp-pkg',
          version: '1.0.0',
          links: { repository: 'ftp://example.com/repo' },
        },
      },
    ],
  };
  const rows = parseNpmSearchOutput(data);
  assert.equal(rows[0].repository, null);
});

test('existing npm test style: canned JSON with new fields', async () => {
  const canned = {
    objects: [
      {
        package: {
          name: 'express',
          version: '4.18.2',
          license: 'MIT',
          description: 'Fast, unopinionated, minimalist web framework',
        },
        downloads: { weekly: 25000000 },
      },
    ],
  };
  const fetch = stubFetch(makeResponse(canned));
  const rows = await search('framework', { fetch });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, 'express');
  assert.equal(rows[0].url, 'https://www.npmjs.com/package/express');
  assert.equal(rows[0].license, 'MIT');
  assert.equal(rows[0].stars, null);
  assert.equal(rows[0].downloads, 25000000);
  assert.equal(rows[0].lastCommit, null);
  assert.equal(rows[0].repository, null);
});

test('parseNpmSearchOutput handles missing package fields gracefully', () => {
  const rows = parseNpmSearchOutput({ objects: [{ package: {} }] });
  assert.equal(rows[0].name, null);
  assert.equal(rows[0].url, null);
  assert.equal(rows[0].license, null);
  assert.equal(rows[0].stars, null);
  assert.equal(rows[0].downloads, null);
  assert.equal(rows[0].lastCommit, null);
  assert.equal(rows[0].repository, null);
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

test('non-2xx non-429 status throws non-retryable error', async () => {
  const fetch = stubFetch(makeResponse(null, { status: 500 }));
  await assert.rejects(search('q', { fetch }), /status 500/);
});
