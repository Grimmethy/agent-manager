'use strict';
require('../../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runPriorArtSearch, buildAdapters } = require('../../src/search/prior-art-runner');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'prior-art-runner-'));
}

function stubAdapter(name, rows, shouldFail) {
  let calls = 0;
  return {
    name,
    query: 'stub-query',
    calls: () => calls,
    async search() {
      calls += 1;
      if (shouldFail) {
        const err = new Error(`${name} failed`);
        err.status = 500;
        throw err;
      }
      return rows;
    },
  };
}

function noSleep() {
  return async () => {};
}

test('all sources done with results passes rows to writer', async () => {
  const tmp = makeTempDir();
  const adapters = {
    'github-repos': stubAdapter('github-repos', [{ name: 'a', url: 'https://a' }]),
    'github-code': stubAdapter('github-code', [{ name: 'b', url: 'https://b' }]),
    'huggingface': stubAdapter('huggingface', [{ name: 'c', url: 'https://c' }]),
    'npm': stubAdapter('npm', [{ name: 'd', url: 'https://d' }]),
    'pypi': stubAdapter('pypi', [{ name: 'e', url: 'https://e' }]),
    'own-repos': stubAdapter('own-repos', [{ name: 'f', url: 'https://f' }]),
    'scouted-leads': stubAdapter('scouted-leads', [{ name: 'g', url: 'https://g' }]),
  };

  const result = await runPriorArtSearch(
    { featuresRoot: tmp, slug: 'test-slug', now: () => new Date('2025-01-01T00:00:00Z').toISOString() },
    adapters,
  );

  assert.equal(result.status, 'done');
  assert.equal(result.file, path.join(tmp, 'test-slug', 'prior-art.md'));
  assert.ok(fs.existsSync(result.file));
  const content = fs.readFileSync(result.file, 'utf8');
  assert.ok(content.includes('status: done'));
  assert.ok(content.includes('- github-repos'));
  assert.ok(content.includes('- github-code'));
  assert.ok(content.includes('- huggingface'));
  assert.ok(content.includes('- npm'));
  assert.ok(content.includes('- pypi'));
  assert.ok(content.includes('- own-repos'));
  assert.ok(content.includes('- scouted-leads'));
  assert.ok(content.includes('a https://a'));
  assert.ok(content.includes('g https://g'));
});

test('one failed source yields overall status failed', async () => {
  const tmp = makeTempDir();
  const adapters = {
    'github-repos': stubAdapter('github-repos', [{ name: 'a', url: 'https://a' }]),
    'github-code': stubAdapter('github-code', [], true),
    'huggingface': stubAdapter('huggingface', [{ name: 'c', url: 'https://c' }]),
    'npm': stubAdapter('npm', [{ name: 'd', url: 'https://d' }]),
    'pypi': stubAdapter('pypi', [{ name: 'e', url: 'https://e' }]),
    'own-repos': stubAdapter('own-repos', [{ name: 'f', url: 'https://f' }]),
    'scouted-leads': stubAdapter('scouted-leads', [{ name: 'g', url: 'https://g' }]),
  };

  const result = await runPriorArtSearch(
    { featuresRoot: tmp, slug: 'test-slug', now: () => new Date('2025-01-01T00:00:00Z').toISOString() },
    adapters,
  );

  assert.equal(result.status, 'failed');
  assert.equal(result.results['github-code'].status, 'failed');
  assert.equal(result.results['github-code'].rows.length, 0);
  const content = fs.readFileSync(result.file, 'utf8');
  assert.ok(content.includes('status: failed'));
});

test('all empty sources yields nothing-found status', async () => {
  const tmp = makeTempDir();
  const adapters = {
    'github-repos': stubAdapter('github-repos', []),
    'github-code': stubAdapter('github-code', []),
    'huggingface': stubAdapter('huggingface', []),
    'npm': stubAdapter('npm', []),
    'pypi': stubAdapter('pypi', []),
    'own-repos': stubAdapter('own-repos', []),
    'scouted-leads': stubAdapter('scouted-leads', []),
  };

  const result = await runPriorArtSearch(
    { featuresRoot: tmp, slug: 'test-slug', now: () => new Date('2025-01-01T00:00:00Z').toISOString() },
    adapters,
  );

  assert.equal(result.status, 'nothing-found');
  const content = fs.readFileSync(result.file, 'utf8');
  assert.ok(content.includes('status: nothing-found'));
});

test('featuresRoot is honored and not hardcoded', async () => {
  const tmp = makeTempDir();
  const adapters = {
    'github-repos': stubAdapter('github-repos', [{ name: 'a', url: 'https://a' }]),
    'github-code': stubAdapter('github-code', [{ name: 'b', url: 'https://b' }]),
    'huggingface': stubAdapter('huggingface', [{ name: 'c', url: 'https://c' }]),
    'npm': stubAdapter('npm', [{ name: 'd', url: 'https://d' }]),
    'pypi': stubAdapter('pypi', [{ name: 'e', url: 'https://e' }]),
    'own-repos': stubAdapter('own-repos', [{ name: 'f', url: 'https://f' }]),
    'scouted-leads': stubAdapter('scouted-leads', [{ name: 'g', url: 'https://g' }]),
  };

  const customRoot = path.join(tmp, 'custom', 'path');
  const result = await runPriorArtSearch(
    { featuresRoot: customRoot, slug: 'my-slug', now: () => new Date('2025-01-01T00:00:00Z').toISOString() },
    adapters,
  );

  assert.equal(result.file, path.join(customRoot, 'my-slug', 'prior-art.md'));
  assert.ok(fs.existsSync(result.file));
  assert.ok(fs.existsSync(customRoot));
});

test('buildAdapters returns seven adapters with search methods', () => {
  const adapters = buildAdapters({
    featuresRoot: '/tmp/f',
    slug: 's',
    reposRoot: '/tmp/r',
    leadsPath: '/tmp/l.json',
    gh: async () => '[]',
    fetch: async () => ({ status: 200, json: async () => [] }),
    sleep: noSleep,
    now: () => '2025-01-01T00:00:00Z',
  });

  const keys = Object.keys(adapters);
  assert.equal(keys.length, 7);
  for (const key of keys) {
    assert.equal(typeof adapters[key].search, 'function', `adapter ${key} missing search`);
    assert.equal(typeof adapters[key].name, 'string');
    assert.equal(typeof adapters[key].query, 'string');
  }
});
