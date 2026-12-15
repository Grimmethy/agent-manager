'use strict';
require('../../../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const { ownRepos, extractSpdxFromLicense, readLastCommitDate } = require('../../../src/search/adapters/own-repos');

// ---- helpers ----

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'own-repos-test-'));
}

function makeStubExecFile(outputsByCwd) {
  return function stubExecFile(cmd, args, opts, cb) {
    const key = opts && opts.cwd;
    const out = key != null ? outputsByCwd[key] : null;
    if (out && out.error) {
      cb(out.error, '', '');
      return;
    }
    cb(null, out || '', '');
  };
}

// ---- tests ----

test('extractSpdxFromLicense extracts MIT', () => {
  assert.equal(
    extractSpdxFromLicense('Licensed under the MIT License\nCopyright 2024'),
    'MIT',
  );
});

test('extractSpdxFromLicense extracts Apache-2.0', () => {
  assert.equal(
    extractSpdxFromLicense('SPDX-License-Identifier: Apache-2.0'),
    'Apache-2.0',
  );
});

test('extractSpdxFromLicense returns null when no license found', () => {
  assert.equal(extractSpdxFromLicense('No license here'), null);
});

test('extractSpdxFromLicense handles empty input', () => {
  assert.equal(extractSpdxFromLicense(''), null);
  assert.equal(extractSpdxFromLicense(null), null);
});

test('ownRepos returns failed when reposRoot is empty', async () => {
  const result = await ownRepos('', { execFile: makeStubExecFile({}) });
  assert.equal(result.status, 'failed');
  assert.match(result.error, /reposRoot/);
});

test('ownRepos returns failed when execFile is missing', async () => {
  const result = await ownRepos('/tmp/x', { execFile: null });
  assert.equal(result.status, 'failed');
  assert.match(result.error, /execFile/);
});

test('ownRepos lists repos and extracts SPDX + commit date', async () => {
  const tmp = makeTmpDir();
  try {
    // Create two repos
    const repoA = path.join(tmp, 'repo-a');
    const repoB = path.join(tmp, 'repo-b');
    fs.mkdirSync(repoA);
    fs.mkdirSync(repoB);
    fs.writeFileSync(path.join(repoA, 'LICENSE'), 'MIT License\nCopyright 2024');
    fs.writeFileSync(path.join(repoB, 'LICENSE'), 'Apache-2.0 License');

    const stubExec = makeStubExecFile({
      [repoA]: '2024-01-15',
      [repoB]: '2024-06-20',
    });

    const result = await ownRepos(tmp, { execFile: stubExec });
    assert.equal(result.status, 'ok');
    assert.equal(result.results.length, 2);

    const a = result.results.find((r) => r.name === 'repo-a');
    const b = result.results.find((r) => r.name === 'repo-b');
    assert.equal(a.license, 'MIT');
    assert.equal(a.lastCommitDate, '2024-01-15');
    assert.equal(a.stars, 0);
    assert.equal(b.license, 'Apache-2.0');
    assert.equal(b.lastCommitDate, '2024-06-20');
    assert.equal(b.stars, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ownRepos handles missing LICENSE gracefully', async () => {
  const tmp = makeTmpDir();
  try {
    const repoPath = path.join(tmp, 'no-license-repo');
    fs.mkdirSync(repoPath);
    // No LICENSE file

    const stubExec = makeStubExecFile({ [repoPath]: '2024-03-01' });
    const result = await ownRepos(tmp, { execFile: stubExec });
    assert.equal(result.status, 'ok');
    assert.equal(result.results.length, 1);
    assert.equal(result.results[0].license, null);
    assert.equal(result.results[0].lastCommitDate, '2024-03-01');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ownRepos skips non-directory entries', async () => {
  const tmp = makeTmpDir();
  try {
    const repoPath = path.join(tmp, 'real-repo');
    fs.mkdirSync(repoPath);
    fs.writeFileSync(path.join(repoPath, 'LICENSE'), 'BSD License');
    // Create a file that should be skipped
    fs.writeFileSync(path.join(tmp, 'not-a-repo.txt'), 'ignore');

    const stubExec = makeStubExecFile({ [repoPath]: '2024-07-01' });
    const result = await ownRepos(tmp, { execFile: stubExec });
    assert.equal(result.status, 'ok');
    assert.equal(result.results.length, 1);
    assert.equal(result.results[0].name, 'real-repo');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ownRepos reports failed for nonexistent reposRoot', async () => {
  const result = await ownRepos('/tmp/nonexistent-path-xyz-12345', {
    execFile: makeStubExecFile({}),
  });
  assert.equal(result.status, 'failed');
});

test('readLastCommitDate resolves with stdout', async () => {
  const stubExec = (cmd, args, opts, cb) => cb(null, '2024-12-01\n', '');
  const date = await readLastCommitDate('/some/path', stubExec);
  assert.equal(date, '2024-12-01');
});

test('readLastCommitDate handles execFile error', async () => {
  const stubExec = (cmd, args, opts, cb) => cb(new Error('git not found'), '', '');
  await assert.rejects(readLastCommitDate('/x', stubExec), /git not found/);
});

test('extractSpdxFromLicense reads the full Apache and GPL license texts', () => {
  assert.equal(extractSpdxFromLicense('                                 Apache License\n                           Version 2.0, January 2004'), 'Apache-2.0');
  assert.equal(extractSpdxFromLicense('GNU GENERAL PUBLIC LICENSE\n Version 3, 29 June 2007'), 'GPL-3.0');
});

test('githubUrlFromRemote turns ssh and https remotes into the https GitHub URL and ignores others', () => {
  const { githubUrlFromRemote } = require('../../../src/search/adapters/own-repos');
  assert.equal(githubUrlFromRemote('git@github.com:a/b.git'), 'https://github.com/a/b');
  assert.equal(githubUrlFromRemote('https://github.com/a/b'), 'https://github.com/a/b');
  assert.equal(githubUrlFromRemote('/media/x/bare.git'), null);
});
