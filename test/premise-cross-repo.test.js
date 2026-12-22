'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { findInNamedProject } = require('../src/premise-cross-repo.js');

function makeAlpha() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'premise-xrepo-'));
  const alphaRoot = path.join(tmp, 'alpha');
  fs.mkdirSync(path.join(alphaRoot, 'src'), { recursive: true });
  fs.writeFileSync(path.join(alphaRoot, 'src', 'loop.js'), '// loop\n');
  return { tmp, alphaRoot, projects: [{ name: 'alpha', repoRoot: alphaRoot }] };
}

test('whole-token project name match returns the file', () => {
  const { alphaRoot, projects } = makeAlpha();
  const got = findInNamedProject('src/loop.js', 'fix src/loop.js in alpha', projects);
  assert.deepEqual(got, { repo: 'alpha', absPath: path.join(alphaRoot, 'src', 'loop.js') });
});

test('substring of a longer word does not match the project', () => {
  const { projects } = makeAlpha();
  assert.equal(findInNamedProject('src/loop.js', 'see src/loop.js in alphabet', projects), null);
});

test('hyphenated neighbour does not match the project', () => {
  const { projects } = makeAlpha();
  assert.equal(findInNamedProject('src/loop.js', 'see src/loop.js in alpha-beta', projects), null);
});

test('a directory at the cited path returns null', () => {
  const { projects } = makeAlpha();
  assert.equal(findInNamedProject('src', 'fix src in alpha', projects), null);
});

test('a suffix-only match returns null (no basename matching)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'premise-xrepo-'));
  const alphaRoot = path.join(tmp, 'alpha');
  fs.mkdirSync(path.join(alphaRoot, 'other', 'src'), { recursive: true });
  fs.writeFileSync(path.join(alphaRoot, 'other', 'src', 'loop.js'), '// loop\n');
  const projects = [{ name: 'alpha', repoRoot: alphaRoot }];
  assert.equal(findInNamedProject('src/loop.js', 'fix src/loop.js in alpha', projects), null);
});

test('a statSync error returns null without throwing', () => {
  const projects = [{ name: 'ghost', repoRoot: path.join(os.tmpdir(), 'no-such-root-xyz-123') }];
  assert.equal(findInNamedProject('src/loop.js', 'fix src/loop.js in ghost', projects), null);
});
