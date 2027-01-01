'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseNpmSearchOutput, search, isRetryable } = require('./npm.js');

// Fixture-only tests: no network access, no live registry.
function fixture(pkg, downloads) {
  return { objects: [{ package: pkg, score: {}, downloads }] };
}

function assertRowShape(row) {
  assert.ok('repository' in row, 'row must have a repository key');
  assert.ok('downloads' in row, 'row must have a downloads key');
  assert.ok('lastCommit' in row, 'row must have a lastCommit key');
  assert.ok(!('stars' in row), 'row must not have a stars key');
}

test('https repository is kept', () => {
  const [row] = parseNpmSearchOutput(fixture({
    name: 'alpha',
    version: '1.0.0',
    date: '2026-01-01T00:00:00.000Z',
    links: { repository: 'https://github.com/example/alpha' },
  }, { weekly: 1200 }));
  assertRowShape(row);
  assert.equal(row.repository, 'https://github.com/example/alpha');
  assert.equal(row.downloads, 1200);
  assert.equal(row.lastCommit, '2026-01-01T00:00:00.000Z');
});

test('git+ssh://git@ repository is normalized to https', () => {
  const [row] = parseNpmSearchOutput(fixture({
    name: 'beta',
    date: '2026-01-01T00:00:00.000Z',
    links: { repository: 'git+ssh://git@github.com/example/beta.git' },
  }, { weekly: 5 }));
  assertRowShape(row);
  assert.equal(row.repository, 'https://github.com/example/beta');
});

test('non-https repository gives repository null without throwing', () => {
  const [row] = parseNpmSearchOutput(fixture({
    name: 'gamma',
    date: '2026-01-01T00:00:00.000Z',
    links: { repository: 'http://example.com/gamma' },
  }, { weekly: 5 }));
  assertRowShape(row);
  assert.equal(row.repository, null);
});

test('negative weekly downloads give downloads null without throwing', () => {
  const [row] = parseNpmSearchOutput(fixture({
    name: 'delta',
    date: '2026-01-01T00:00:00.000Z',
    links: { repository: 'https://github.com/example/delta' },
  }, { weekly: -3 }));
  assertRowShape(row);
  assert.equal(row.downloads, null);
});

test('NaN weekly downloads give downloads null without throwing', () => {
  const [row] = parseNpmSearchOutput(fixture({
    name: 'epsilon',
    date: '2026-01-01T00:00:00.000Z',
    links: { repository: 'https://github.com/example/epsilon' },
  }, { weekly: NaN }));
  assertRowShape(row);
  assert.equal(row.downloads, null);
});

test('missing package.date gives lastCommit null without throwing', () => {
  const [row] = parseNpmSearchOutput(fixture({
    name: 'zeta',
    links: { repository: 'https://github.com/example/zeta' },
  }, { weekly: 7 }));
  assertRowShape(row);
  assert.equal(row.lastCommit, null);
});

// --- Added: repository normalization branches ---

test('git:// repository is converted to https', () => {
  const [row] = parseNpmSearchOutput(fixture({
    name: 'eta',
    date: '2026-01-01T00:00:00.000Z',
    links: { repository: 'git://github.com/example/eta.git' },
  }, { weekly: 5 }));
  assert.equal(row.repository, 'https://github.com/example/eta');
});

test('ssh://git@host:path repository (colon separator) is converted to https', () => {
  const [row] = parseNpmSearchOutput(fixture({
    name: 'theta',
    date: '2026-01-01T00:00:00.000Z',
    links: { repository: 'ssh://git@github.com:example/theta.git' },
  }, { weekly: 5 }));
  assert.equal(row.repository, 'https://github.com/example/theta');
});

test('plain https repository with trailing .git has the .git removed', () => {
  const [row] = parseNpmSearchOutput(fixture({
    name: 'iota',
    date: '2026-01-01T00:00:00.000Z',
    links: { repository: 'https://github.com/example/plain.git' },
  }, { weekly: 5 }));
  assert.equal(row.repository, 'https://github.com/example/plain');
});

test('empty or non-string repository gives repository null', () => {
  const empty = parseNpmSearchOutput(fixture({
    name: 'kappa',
    date: '2026-01-01T00:00:00.000Z',
    links: { repository: '' },
  }, { weekly: 5 }));
  assert.equal(empty[0].repository, null);
  const numeric = parseNpmSearchOutput(fixture({
    name: 'lambda',
    date: '2026-01-01T00:00:00.000Z',
    links: { repository: 42 },
  }, { weekly: 5 }));
  assert.equal(numeric[0].repository, null);
});

// --- Added: weekly download boundaries ---

test('weekly 0 gives downloads 0, not null', () => {
  const [row] = parseNpmSearchOutput(fixture({
    name: 'mu',
    date: '2026-01-01T00:00:00.000Z',
    links: { repository: 'https://github.com/example/mu' },
  }, { weekly: 0 }));
  assert.equal(row.downloads, 0);
});

test('Infinity or string weekly downloads give downloads null', () => {
  const inf = parseNpmSearchOutput(fixture({
    name: 'nu',
    date: '2026-01-01T00:00:00.000Z',
    links: { repository: 'https://github.com/example/nu' },
  }, { weekly: Infinity }));
  assert.equal(inf[0].downloads, null);
  const str = parseNpmSearchOutput(fixture({
    name: 'xi',
    date: '2026-01-01T00:00:00.000Z',
    links: { repository: 'https://github.com/example/xi' },
  }, { weekly: '5' }));
  assert.equal(str[0].downloads, null);
});

test('missing downloads object gives downloads null', () => {
  const [row] = parseNpmSearchOutput(fixture({
    name: 'omicron',
    date: '2026-01-01T00:00:00.000Z',
    links: { repository: 'https://github.com/example/omicron' },
  }, undefined));
  assert.equal(row.downloads, null);
});

// --- Added: lastCommit date parsing ---

test('unparseable package.date gives lastCommit null', () => {
  const [row] = parseNpmSearchOutput(fixture({
    name: 'pi',
    date: 'not a date',
    links: { repository: 'https://github.com/example/pi' },
  }, { weekly: 5 }));
  assert.equal(row.lastCommit, null);
});

// --- Added: url, name and field defaults ---

test('url is the npmjs package page for the name', () => {
  const [row] = parseNpmSearchOutput(fixture({
    name: 'alpha',
    date: '2026-01-01T00:00:00.000Z',
    links: { repository: 'https://github.com/example/alpha' },
  }, { weekly: 5 }));
  assert.equal(row.name, 'alpha');
  assert.equal(row.url, 'https://www.npmjs.com/package/alpha');
});

test('missing name gives name null and url null', () => {
  const [row] = parseNpmSearchOutput(fixture({
    date: '2026-01-01T00:00:00.000Z',
    links: { repository: 'https://github.com/example/anon' },
  }, { weekly: 5 }));
  assert.equal(row.name, null);
  assert.equal(row.url, null);
});

test('missing license, description and version take their defaults', () => {
  const [row] = parseNpmSearchOutput(fixture({
    name: 'rho',
    date: '2026-01-01T00:00:00.000Z',
    links: { repository: 'https://github.com/example/rho' },
  }, { weekly: 5 }));
  assert.equal(row.license, null);
  assert.equal(row.description, '');
  assert.equal(row.version, '');
});

// --- Added: response shape errors ---

test('non-object response throws unexpected response shape', () => {
  assert.throws(() => parseNpmSearchOutput(null), /unexpected response shape/);
  assert.throws(() => parseNpmSearchOutput('text'), /unexpected response shape/);
});

test('object without objects array throws unexpected response shape', () => {
  assert.throws(() => parseNpmSearchOutput({}), /unexpected response shape/);
  assert.throws(() => parseNpmSearchOutput({ objects: 'nope' }), /unexpected response shape/);
});

// --- Added: isRetryable ---

test('isRetryable is true for 429 and transport error codes', () => {
  assert.equal(isRetryable({ status: 429 }), true);
  assert.equal(isRetryable({ statusCode: 429 }), true);
  for (const code of ['ECONNREFUSED', 'ETIMEDOUT', 'ECONNRESET', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN']) {
    assert.equal(isRetryable({ code }), true, code);
  }
  assert.equal(isRetryable({ message: 'Rate limit exceeded' }), true);
});

test('isRetryable is false for other errors and non-objects', () => {
  assert.equal(isRetryable({ status: 500 }), false);
  assert.equal(isRetryable({ code: 'EPERM' }), false);
  assert.equal(isRetryable({ message: 'bad request' }), false);
  assert.equal(isRetryable(null), false);
  assert.equal(isRetryable('ECONNRESET'), false);
});

// --- Added: search() through an injected fetch stub ---

test('search requires an injected fetch function', async () => {
  await assert.rejects(() => search('x'), /requires a fetch function/);
});

test('search encodes the query and returns parsed rows', async () => {
  let calledUrl = null;
  const fetchStub = async (url) => {
    calledUrl = url;
    return {
      status: 200,
      json: async () => fixture({
        name: 'sigma',
        date: '2026-01-01T00:00:00.000Z',
        links: { repository: 'https://github.com/example/sigma' },
      }, { weekly: 9 }),
    };
  };
  const rows = await search('a b', { fetch: fetchStub });
  assert.equal(calledUrl, 'https://registry.npmjs.org/-/v1/search?text=a%20b');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, 'sigma');
  assert.equal(rows[0].downloads, 9);
});

test('search marks a 429 response as retryable', async () => {
  const fetchStub = async () => ({ status: 429, json: async () => ({}) });
  await assert.rejects(() => search('x', { fetch: fetchStub }), (err) => {
    assert.equal(err.status, 429);
    assert.equal(isRetryable(err), true);
    return true;
  });
});

test('search gives a non-retryable error for a 500 response', async () => {
  const fetchStub = async () => ({ status: 500, json: async () => ({}) });
  await assert.rejects(() => search('x', { fetch: fetchStub }), (err) => {
    assert.equal(err.status, 500);
    assert.equal(isRetryable(err), false);
    return true;
  });
});

test('search wraps a transport failure and keeps the cause', async () => {
  const original = new Error('boom');
  const fetchStub = async () => { throw original; };
  await assert.rejects(() => search('x', { fetch: fetchStub }), (err) => {
    assert.equal(err.message, 'npm search failed: boom');
    assert.equal(err.cause, original);
    return true;
  });
});
