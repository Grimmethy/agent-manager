'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { parseRepoFacts, isMITCompatible, cloneRepo } = require('./repo-examination-facts');

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const FULL_REPO = {
  full_name: 'octocat/hello-world',
  stargazers_count: 42,
  forks_count: 7,
  open_issues_count: 3,
  pushed_at: '2025-06-01T12:00:00Z',
  license: {
    spdx_id: 'MIT',
    name: 'MIT License',
    url: 'https://api.github.com/licenses/mit',
  },
};

const NULL_LICENSE_REPO = {
  full_name: 'octocat/empty-license',
  stargazers_count: 10,
  forks_count: 2,
  open_issues_count: 0,
  pushed_at: '2025-01-01T00:00:00Z',
  license: null,
};

const GPL_REPO = {
  full_name: 'gnu/gpl-repo',
  stargazers_count: 100,
  forks_count: 20,
  open_issues_count: 5,
  pushed_at: '2025-03-15T08:30:00Z',
  license: {
    spdx_id: 'GPL-3.0',
    name: 'GNU General Public License v3.0',
    url: 'https://api.github.com/licenses/gpl-3.0',
  },
};

const NO_LICENSE_FIELD_REPO = {
  full_name: 'octocat/no-license-key',
  stargazers_count: 5,
  forks_count: 1,
  open_issues_count: 0,
  pushed_at: null,
};

const COMMITS = [
  { sha: 'aaa', commit: { author: { date: '2025-06-10T00:00:00Z' } } },
  { sha: 'bbb', commit: { author: { date: '2025-06-11T00:00:00Z' } } },
  { sha: 'ccc', commit: { author: { date: '2025-06-12T00:00:00Z' } } },
];

// ---------------------------------------------------------------------------
// Tests: parseRepoFacts
// ---------------------------------------------------------------------------

test('parseRepoFacts returns a complete facts record for a full repo', () => {
  const facts = parseRepoFacts(FULL_REPO, COMMITS);
  assert.deepEqual(facts, {
    stars: 42,
    forks: 7,
    openIssues: 3,
    pushedAt: '2025-06-01T12:00:00Z',
    licenseSpdxId: 'MIT',
    commitsLast14Days: 3,
    isMITCompatible: true,
  });
});

test('parseRepoFacts returns null licenseSpdxId and false isMITCompatible when license is null', () => {
  const facts = parseRepoFacts(NULL_LICENSE_REPO, []);
  assert.equal(facts.licenseSpdxId, null);
  assert.equal(facts.isMITCompatible, false);
});

test('parseRepoFacts returns false isMITCompatible for GPL-3.0', () => {
  const facts = parseRepoFacts(GPL_REPO, []);
  assert.equal(facts.licenseSpdxId, 'GPL-3.0');
  assert.equal(facts.isMITCompatible, false);
});

test('parseRepoFacts returns 0 commitsLast14Days for an empty commits array', () => {
  const facts = parseRepoFacts(FULL_REPO, []);
  assert.equal(facts.commitsLast14Days, 0);
});

test('parseRepoFacts handles missing fields as null', () => {
  const facts = parseRepoFacts(NO_LICENSE_FIELD_REPO, []);
  assert.equal(facts.licenseSpdxId, null);
  assert.equal(facts.pushedAt, null);
  assert.equal(facts.isMITCompatible, false);
});

test('parseRepoFacts throws when repoJson is not an object', () => {
  assert.throws(() => parseRepoFacts(null, []), { message: /repoJson must be an object/ });
  assert.throws(() => parseRepoFacts('string', []), { message: /repoJson must be an object/ });
  assert.throws(() => parseRepoFacts([], []), { message: /repoJson must be an object/ });
});

test('parseRepoFacts throws when commitsJson is not an array', () => {
  assert.throws(() => parseRepoFacts(FULL_REPO, null), { message: /commitsJson must be an array/ });
  assert.throws(() => parseRepoFacts(FULL_REPO, 'string'), { message: /commitsJson must be an array/ });
  assert.throws(() => parseRepoFacts(FULL_REPO, {}), { message: /commitsJson must be an array/ });
});

// ---------------------------------------------------------------------------
// Tests: isMITCompatible
// ---------------------------------------------------------------------------

test('isMITCompatible returns true for all allowlist members', () => {
  const allowlist = ['MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', 'Unlicense', 'CC0-1.0'];
  for (const id of allowlist) {
    assert.equal(isMITCompatible(id), true, `expected ${id} to be MIT-compatible`);
  }
});

test('isMITCompatible returns false for GPL-3.0, null, and undefined', () => {
  assert.equal(isMITCompatible('GPL-3.0'), false);
  assert.equal(isMITCompatible(null), false);
  assert.equal(isMITCompatible(undefined), false);
});

test('isMITCompatible returns false for unknown SPDX ids', () => {
  assert.equal(isMITCompatible('WTFPL'), false);
  assert.equal(isMITCompatible('LGPL-2.1'), false);
  assert.equal(isMITCompatible(''), false);
});

// ---------------------------------------------------------------------------
// Tests: cloneRepo
// ---------------------------------------------------------------------------

test('cloneRepo calls git with the exact argv and returns the dest path', () => {
  const recorded = [];
  const fakeRun = (cmd, args) => {
    recorded.push({ cmd, args });
  };
  const dest = cloneRepo('octocat', 'hello-world', '/tmp/clones', fakeRun);

  assert.equal(dest, '/tmp/clones/octocat-hello-world');
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].cmd, 'git');
  assert.deepEqual(recorded[0].args, [
    'clone',
    '--depth',
    '50',
    'https://github.com/octocat/hello-world.git',
    '/tmp/clones/octocat-hello-world',
  ]);
});

test('cloneRepo throws on invalid owner before calling run', () => {
  const fakeRun = () => { throw new Error('should not be called'); };
  assert.throws(() => cloneRepo('bad owner!', 'repo', '/tmp/clones', fakeRun), /Invalid owner/);
  assert.throws(() => cloneRepo(123, 'repo', '/tmp/clones', fakeRun), /Invalid owner/);
  assert.throws(() => cloneRepo('', 'repo', '/tmp/clones', fakeRun), /Invalid owner/);
});

test('cloneRepo throws on invalid repo before calling run', () => {
  const fakeRun = () => { throw new Error('should not be called'); };
  assert.throws(() => cloneRepo('owner', 'bad repo!', '/tmp/clones', fakeRun), /Invalid repo/);
  assert.throws(() => cloneRepo('owner', '', '/tmp/clones', fakeRun), /Invalid repo/);
});
