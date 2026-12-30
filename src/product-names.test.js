'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { KNOWN_PRODUCT_NAMES, findBasenameInRepo } = require('./product-names.js');

function makeTree(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'product-names-'));
  for (const rel of files) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, '');
  }
  return root;
}

test('KNOWN_PRODUCT_NAMES holds exactly the 20 listed names', () => {
  assert.equal(KNOWN_PRODUCT_NAMES.size, 20);
  assert.ok(KNOWN_PRODUCT_NAMES.has('next.js'));
  assert.ok(KNOWN_PRODUCT_NAMES.has('lodash.js'));
  assert.equal(KNOWN_PRODUCT_NAMES.has('socket.io.js'), false);
  assert.equal(Object.isFrozen(KNOWN_PRODUCT_NAMES), true);
});

test('KNOWN_PRODUCT_NAMES rejects add, delete and clear', () => {
  assert.throws(() => KNOWN_PRODUCT_NAMES.add('x.js'), TypeError);
  assert.throws(() => KNOWN_PRODUCT_NAMES.delete('next.js'), TypeError);
  assert.throws(() => KNOWN_PRODUCT_NAMES.clear(), TypeError);
  assert.equal(KNOWN_PRODUCT_NAMES.size, 20);
});

test('findBasenameInRepo matches case-insensitively inside a nested node_modules dir', () => {
  const root = makeTree(['node_modules/pkg/Next.js']);
  try {
    assert.equal(findBasenameInRepo('next.js', root, []), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('findBasenameInRepo returns false when nothing matches', () => {
  const root = makeTree(['src/app.js']);
  try {
    assert.equal(findBasenameInRepo('next.js', root, []), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('findBasenameInRepo returns unknown when repoRoot does not exist', () => {
  const missing = path.join(os.tmpdir(), `product-names-missing-${process.pid}-${Date.now()}`);
  assert.equal(findBasenameInRepo('next.js', missing, []), 'unknown');
});

test('findBasenameInRepo finds a match only under an extraRoots entry', () => {
  const root = makeTree(['src/app.js']);
  const outside = makeTree(['lib/Chart.js']);
  try {
    assert.equal(findBasenameInRepo('chart.js', root, [outside]), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
