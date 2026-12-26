'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readBaseSha } = require('./base-ref-sha.js');

const SHA = 'a'.repeat(40);
const SHA2 = 'b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0';

// Each test gets its own temp repo skeleton under os.tmpdir(); it is removed in finally.
function withRepo(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'base-ref-sha-'));
  try {
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeLooseRef(dir, branch, content) {
  const p = path.join(dir, '.git', 'refs', 'remotes', 'origin', branch);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
}

test('loose ref is found and trimmed', () => {
  withRepo((dir) => {
    writeLooseRef(dir, 'main', `${SHA}\n`);
    assert.equal(readBaseSha(dir, 'main'), SHA);
  });
});

test('missing loose ref is found in packed-refs', () => {
  withRepo((dir) => {
    fs.writeFileSync(path.join(dir, '.git', 'packed-refs'),
      `# pack-refs with: peeled fully-peeled sorted \n${SHA2} refs/remotes/origin/feature\n${SHA} refs/remotes/origin/main\n^${SHA2}\n`);
    assert.equal(readBaseSha(dir, 'main'), SHA);
  });
});

test('malformed sha returns null', () => {
  withRepo((dir) => {
    writeLooseRef(dir, 'main', 'zz12\n');
    assert.equal(readBaseSha(dir, 'main'), null);
    writeLooseRef(dir, 'main', 'a'.repeat(39) + '\n');
    assert.equal(readBaseSha(dir, 'main'), null);
  });
});

test('missing ref returns null', () => {
  withRepo((dir) => {
    assert.equal(readBaseSha(dir, 'main'), null);
    fs.writeFileSync(path.join(dir, '.git', 'packed-refs'), `${SHA2} refs/remotes/origin/other\n`);
    assert.equal(readBaseSha(dir, 'main'), null);
  });
});

test('.git as a file returns null', () => {
  withRepo((dir) => {
    fs.rmSync(path.join(dir, '.git'), { recursive: true, force: true });
    fs.writeFileSync(path.join(dir, '.git'), 'gitdir: /elsewhere/.git/worktrees/x\n');
    assert.equal(readBaseSha(dir, 'main'), null);
  });
});

test('unreadable loose ref (directory in its place) returns null', () => {
  withRepo((dir) => {
    fs.mkdirSync(path.join(dir, '.git', 'refs', 'remotes', 'origin', 'main'), { recursive: true });
    assert.equal(readBaseSha(dir, 'main'), null);
  });
});
