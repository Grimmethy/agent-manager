'use strict';

// statsLine: npm rows print repository, weekly downloads and last commit in place of stars; other adapters keep stars.

const test = require('node:test');
const assert = require('node:assert/strict');
const { statsLine } = require('./feature-search');

test('npm row with all fields: repository, downloads and last commit shown, license and size kept, no stars', () => {
  const line = statsLine({
    source: 'npm',
    license: 'MIT',
    repository: 'https://github.com/acme/queue',
    downloads: 1234,
    size: 5,
    lastCommit: '2026-11-01T00:00:00.000Z',
  });
  assert.ok(line.includes('repository: https://github.com/acme/queue'), line);
  assert.ok(line.includes('downloads: 1234/wk'), line);
  assert.ok(line.includes('last commit: 2026-11-01T00:00:00.000Z'), line);
  assert.ok(line.includes('license: MIT'), line);
  assert.ok(line.includes('size: 5'), line);
  assert.ok(!/stars/.test(line), line);
});

test('npm row with null fields: renders none for each, does not throw, no stars', () => {
  const line = statsLine({ source: 'npm', license: null, repository: null, downloads: null, size: null, lastCommit: null });
  assert.ok(line.includes('license: none'), line);
  assert.ok(line.includes('repository: none'), line);
  assert.ok(line.includes('downloads: none'), line);
  assert.ok(line.includes('last commit: none'), line);
  assert.ok(!/stars/.test(line), line);
});

test('non-npm row keeps the stars segment unchanged', () => {
  const line = statsLine({ source: 'github-repos', license: 'MIT', stars: 42, size: 7, lastCommit: '2026-10-30' });
  assert.equal(line, '  license: MIT | stars: 42 | size: 7 | last commit: 2026-10-30');
});

test('npm row is one line with no line break', () => {
  const line = statsLine({ source: 'npm', license: 'MIT', repository: 'https://github.com/a/b', downloads: 1, size: null, lastCommit: '2026-01-01' });
  assert.ok(!line.includes('\n'));
});
