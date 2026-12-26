'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseNpmSearchOutput } = require('./npm.js');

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
